import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { obj, type Row } from "../packages/shared/src/domain";
import { emitOperationalEvent } from "../packages/shared/src/operational-event";
import {
  claimLocalWorker,
  CoreRequestError,
  LocalPredictionWorker,
  LocalFileConflict,
} from "./local-prediction-worker";
import { predictWithCodex } from "./local-codex";
import { predictWithHelper } from "./local-gemini";
import { assertCoreOrigin, remoteCoreEnabled } from "./core-origin";
import { configuredCodexModel } from "./ai-child-env";

const { values } = parseArgs({
  options: {
    "data-home": { type: "string" },
    once: { type: "boolean" },
    model: { type: "string", default: configuredCodexModel() },
    "reasoning-effort": { type: "string", default: "medium" },
    "helper-model": { type: "string", default: "gemini-4-hydrogen-medium" },
    origin: { type: "string", default: "http://127.0.0.1:8787" },
    "remote-core": { type: "boolean" },
    "race-url": { type: "string" },
    "strict-mode": { type: "boolean" },
  },
});
if (values["race-url"]) {
  const url = new URL(values["race-url"]);
  if (!values.once || url.protocol !== "https:" || url.username || url.password ||
      url.port || !["www.keiba.go.jp", "www2.keiba.go.jp", "www.jra.go.jp", "app.jra.jp"].includes(url.hostname))
    throw new Error("OFFICIAL_RACE_URL_AND_ONCE_REQUIRED");
}
const dataHome = path.resolve(
  values["data-home"] ?? path.join(process.env.LOCALAPPDATA ?? ".", "TurfLab"),
);
const home = path.join(dataHome, "local-predictions");
const remoteCore = remoteCoreEnabled(values["remote-core"]);
const coreOrigin = assertCoreOrigin(values.origin!, remoteCore);
const vars = await readFile(path.join(dataHome, ".dev.vars"), "utf8");
const token = vars.match(
  /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
)?.[1];
if (!token) throw new Error("API_TOKEN_MISSING");
const api = async (route: string, body?: unknown) => {
  const response = await fetch(coreOrigin + "/api" + route, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    // Never follow redirects with the credential attached: a redirected Core
    // request must fail instead of leaking the bearer token to another host.
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const error = response.status === 422 ? await response.json().then(obj).catch(() => ({} as Row)) : {};
    const detail = typeof error.error === "string"
      ? error.error.replaceAll(token, "[認証情報]").slice(0, 300)
      : undefined;
    throw new CoreRequestError(response.status, detail);
  }
  return obj(await response.json());
};
const release = await claimLocalWorker(home);
emitOperationalEvent({
  event: "worker.started",
  component: "local-prediction-worker",
  main_model: values.model!,
  reasoning_effort: values["reasoning-effort"]!,
  helper_model: values["helper-model"]!,
  once: values.once ?? false,
  remote_core: remoteCore,
});
try {
  let factors = await readFile(
    path.join(process.cwd(), "prompts/prediction-factors.md"),
    "utf8",
  );
  factors +=
    "\n" +
    (await readFile(
      path.join(process.cwd(), "prompts/prediction-method.md"),
      "utf8",
    ));
  const strategyRulesPath = path.join(process.cwd(), "prompts/ai-strategy-rules.md");
  const strategyRules = await readFile(strategyRulesPath, "utf8").catch(() => "");
  const rulesDir = path.join(process.cwd(), "prompts/rules");
  const freeMode = !values["strict-mode"] && process.env.TURFLAB_FREE_MODE !== "off";
  const effort = values["reasoning-effort"] ?? "medium";
  const infer = (dir: string, prompt: string, model: string, webSearch?: boolean) =>
    predictWithCodex(dir, prompt, model, webSearch, effort);
  const isPaused = async () => {
    const control = await api("/local-predictions/control").catch(() => null);
    return Boolean(control?.paused);
  };
  const worker = new LocalPredictionWorker(
    home, api, factors, values.model!, infer, undefined,
    (stage) => api("/local-predictions/status", {
      status: "running", stage, checked_at: new Date().toISOString(),
    }).catch(() => {}),
    undefined,
    predictWithHelper,
    values["helper-model"],
    undefined,
    freeMode,
    strategyRules,
    strategyRulesPath,
    rulesDir,
    isPaused,
    fetch,
  );
  await worker.init();
  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });
  do {
    const cycleStarted = Date.now();
    let status;
    try {
      if ((await api("/status")).storage_mode !== "local")
        throw new Error("LOCAL_CORE_REQUIRED");
      if (await isPaused()) {
        status = { status: "paused", checked_at: new Date().toISOString() };
      } else {
        status = { ...(await worker.tick(new Date(), values["race-url"])), status: "healthy" };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "LOCAL_WORKER_PAUSED") {
        status = { status: "paused", checked_at: new Date().toISOString() };
      } else {
        status = {
          status: "failed",
          checked_at: new Date().toISOString(),
          error: /^(CORE_HTTP_\d+|CODEX_[A-Z_]+|LOCAL_[A-Z_]+)$/.test(message)
            ? message
            : "LOCAL_WORKER_FAILED",
          // The immutable file that refused the write, when that is the cause.
          ...(error instanceof LocalFileConflict ? { detail: error.file } : {}),
        };
        if (/CORE_HTTP_40[13]/.test(message)) stopping = true;
      }
    }
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, "status.json.tmp"), JSON.stringify(status));
    await rename(
      path.join(home, "status.json.tmp"),
      path.join(home, "status.json"),
    );
    await api("/local-predictions/status", status).catch((error: unknown) => {
      emitOperationalEvent({
        event: "worker.status_publish.failed",
        component: "local-prediction-worker",
        checked_at: status.checked_at,
        error_code: error instanceof CoreRequestError ? error.message : "STATUS_PUBLISH_FAILED",
      });
    });
    // status.json is overwritten by the next cycle, so this is the durable
    // per-cycle history in the process stdout log.
    emitOperationalEvent({
      event: "worker.cycle.completed",
      component: "local-prediction-worker",
      status: status.status,
      checked_at: status.checked_at,
      duration_ms: Date.now() - cycleStarted,
      ...("error" in status ? { error_code: status.error } : {}),
    });
    if (values.once || stopping) break;
    const waitSlices = status.status === "paused" ? 6 : 60;
    for (let i = 0; i < waitSlices && !stopping; i++)
      await new Promise((resolve) => setTimeout(resolve, 5000));
  } while (!stopping);
} finally {
  emitOperationalEvent({
    event: "worker.stopped",
    component: "local-prediction-worker",
    at: new Date().toISOString(),
  });
  await release();
}
