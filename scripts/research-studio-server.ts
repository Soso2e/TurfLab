/** Local-only, research-scoped HTTP gateway. No arbitrary command execution. */
import { createHash, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { JobJournal, parseSubmission, type Job } from "./research-studio-job-journal";
import { expandStudioPlan, STUDIO_VERSION, type StudioPlan } from "../packages/shared/src/boatrace-research-studio";

type Identity = { actor: string; digest: Buffer; audit: boolean };
type GatewayOptions = {
  journal: JobJournal; identities: readonly Identity[];
  run: (job: Job) => Promise<void>; result: (job: Job) => unknown;
  catalog: unknown; validatePlan?: (plan: StudioPlan) => void;
};
const sha = (v: string) => createHash("sha256").update(v).digest();
export function parseIdentities(input: unknown): Identity[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 32) throw new Error("Invalid identities");
  const identities = input.map((v: unknown) => {
    if (!v || typeof v !== "object") throw new Error("Invalid identity");
    const r = v as Record<string, unknown>;
    if (typeof r.actor !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(r.actor) ||
        typeof r.token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(r.token) ||
        (r.audit !== undefined && typeof r.audit !== "boolean") ||
        Object.keys(r).some((k) => !["actor", "token", "audit"].includes(k))) throw new Error("Invalid identity");
    return { actor: r.actor, digest: sha(r.token), audit: r.audit === true };
  });
  if (new Set(identities.map((i) => i.actor)).size !== identities.length ||
      new Set(identities.map((i) => i.digest.toString("hex"))).size !== identities.length)
    throw new Error("Duplicate identity");
  return identities;
}
function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}
async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new Error("JSON required");
  const parts: Buffer[] = []; let size = 0;
  for await (const part of req) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += buf.length;
    if (size > 32_768) throw new Error("Request too large");
    parts.push(buf);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
}
/** A single serial worker; all executable code and data paths are operator-owned. */
export function createResearchGateway(options: GatewayOptions) {
  let active = false;
  let halted = false;
  const limits = new Map<string, { minute: number; count: number }>();
  async function drain() {
    if (active || halted) return;
    active = true;
    try {
      for (let job = options.journal.next(); job; job = options.journal.next()) {
        const started = options.journal.change(job.id, "running");
        try {
          await options.run(started);
          options.journal.change(job.id, "completed");
        } catch {
          options.journal.change(job.id, "failed", "Execution failed; inspect private worker output");
          // Fail closed: an interrupted or failed child may have left local work.
          halted = true;
          break;
        }
      }
    } catch {
      halted = true;
    } finally { active = false; }
  }
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => {
    void (async () => {
      const auth = req.headers.authorization ?? "";
      const identity = /^Bearer [A-Za-z0-9_-]{32,128}$/.test(auth)
        ? options.identities.find((i) => timingSafeEqual(i.digest, sha(auth.slice(7)))) : undefined;
      if (!identity) return json(res, 401, { error: "Unauthorized" });
      const minute = Math.floor(Date.now() / 60_000);
      const limit = limits.get(identity.actor);
      const count = limit?.minute === minute ? limit.count + 1 : 1;
      limits.set(identity.actor, { minute, count });
      if (count > 120) return json(res, 429, { error: "Rate limit" });
      // No CORS or arbitrary URLs; use the same-origin dev proxy or an authorized tunnel.
      const path = req.url ?? "";
      const prefix = "/research/v1";
      if (req.method === "GET" && path === prefix + "/catalog")
        return json(res, 200, { catalog: options.catalog, mode: "retrospective-only", halted });
      if (req.method === "POST" && path === prefix + "/validate") {
        const parsed = parseSubmission(await readBody(req));
        options.validatePlan?.(parsed.plan);
        return json(res, 200, { plan: parsed.plan, cases: expandStudioPlan(parsed.plan).length });
      }
      if (req.method === "POST" && path === prefix + "/jobs") {
        if (identity.audit) return json(res, 403, { error: "Audit identity is read-only" });
        if (halted) return json(res, 503, { error: "Worker halted; operator inspection required" });
        const parsed = parseSubmission(await readBody(req));
        options.validatePlan?.(parsed.plan);
        const job = options.journal.submit(identity.actor, parsed);
        json(res, 202, job);
        void drain();
        return;
      }
      if (req.method === "GET" && path === prefix + "/jobs")
        return json(res, 200, { jobs: options.journal.list(identity.actor, identity.audit), halted });
      const match = /^\/research\/v1\/jobs\/([a-f0-9]{64})(?:\/(result|cancel))?$/.exec(path);
      if (!match) return json(res, 404, { error: "Not found" });
      const job = options.journal.get(match[1], identity.actor, identity.audit);
      if (!job) return json(res, 404, { error: "Not found" });
      if (req.method === "GET" && !match[2]) return json(res, 200, job);
      if (req.method === "GET" && match[2] === "result") {
        if (job.state !== "completed") return json(res, 409, { error: "Result unavailable" });
        try { return json(res, 200, options.result(job)); }
        catch { return json(res, 500, { error: "Stored result unavailable" }); }
      }
      if (req.method === "POST" && match[2] === "cancel" && !identity.audit) {
        if (job.state !== "queued") return json(res, 409, { error: "Only queued jobs can be cancelled" });
        return json(res, 200, options.journal.cancel(job.id, identity.actor));
      }
      return json(res, 405, { error: "Method not allowed" });
    })().catch(() => { if (!res.headersSent) json(res, 400, { error: "Invalid request or job constraint" }); else res.end(); });
  });
  return { server, drain, isActive: () => active };
}
function within(parent: string, child: string) {
  const rel = relative(parent, child);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}
function main() {
  const { values } = parseArgs({ options: { data: { type: "string" }, cache: { type: "string" },
    root: { type: "string" }, identities: { type: "string" }, port: { type: "string", default: "8792" } } });
  if (!values.data || !values.cache || !values.root || !values.identities)
    throw new Error("Usage: research-studio-server --data DATA --cache CACHE --root PRIVATE_DIR --identities PRIVATE_JSON [--port 8792]");
  const root = realpathSync(values.root), data = realpathSync(values.data), cache = realpathSync(values.cache);
  const code = realpathSync(process.cwd());
  if ([data, cache, code].some((p) => within(p, root) || within(root, p)))
    throw new Error("Use a separate private research workspace");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
  const identities = parseIdentities(JSON.parse(readFileSync(values.identities, "utf8")));
  const lock = join(root, ".gateway-lock");
  mkdirSync(lock); // One gateway per root; after abnormal termination operator checks and removes stale lock.
  const jobs = join(root, "jobs");
  const runs = join(root, "runs");
  mkdirSync(runs, { recursive: true });
  const journal = new JobJournal(jobs);
  // Only this operator-provided frozen forecast cache is exposed. The API cannot choose paths.
  const cacheRaw = readFileSync(join(cache, "forecasts.jsonl"));
  const cacheHash = createHash("sha256").update(cacheRaw).digest("hex");
  const metadata = JSON.parse(readFileSync(join(cache, "report.json"), "utf8")) as { metadata?: { forecastFileHash?: string } };
  if (metadata.metadata?.forecastFileHash !== cacheHash) throw new Error("Forecast cache hash mismatch");
  const modelDates = new Map<string, { from: string; to: string }>();
  const observedDays = new Map<string, Set<string>>();
  for (const line of cacheRaw.toString("utf8").split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line) as { modelId: string; date: string };
    if (typeof row.modelId !== "string" || typeof row.date !== "string") throw new Error("Invalid forecast cache");
    const days = observedDays.get(row.modelId) ?? new Set<string>();
    days.add(row.date); observedDays.set(row.modelId, days);
    const old = modelDates.get(row.modelId);
    modelDates.set(row.modelId, { from: !old || row.date < old.from ? row.date : old.from, to: !old || row.date > old.to ? row.date : old.to });
  }
  const gateway = createResearchGateway({
    journal, identities, catalog: { version: STUDIO_VERSION, cacheHash, models: [...modelDates].map(([id, dates]) => ({ id, ...dates })),
      limitations: ["trifecta-only", "fixed-200-yen", "retrospective-only"] },
    validatePlan: (plan) => {
      for (const model of plan.modelIds) {
        const days = observedDays.get(model);
        if (!days || ![...days].some((d) => d >= plan.from && d <= plan.to)) throw new Error("Model/date unavailable");
      }
    },
    run: async (job) => {
      // Recheck cache before launch; the CLI independently verifies its own manifest.
      if (createHash("sha256").update(readFileSync(join(cache, "forecasts.jsonl"))).digest("hex") !== cacheHash)
        throw new Error("Cache changed");
      const plan = join(jobs, job.id + ".plan.json"), output = join(runs, job.id);
      writeFileSync(plan, JSON.stringify(job.plan), { flag: "wx", mode: 0o600 });
      const childEnv = { ...process.env };
      // Credentials are read from a file, not provided to the child by the API.
      delete childEnv.API_TOKEN;
      const log = openSync(join(jobs, job.id + ".worker.log"), "wx", 0o600);
      try { await new Promise<void>((accept, reject) => {
        const child = spawn(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main",
          resolve("node_modules/tsx/dist/cli.mjs"), resolve("scripts/boatrace-research-studio.ts"),
          "run", "--plan", plan, "--data", data, "--cache", cache, "--out", output],
          { cwd: process.cwd(), env: childEnv, shell: false, stdio: ["ignore", log, log], windowsHide: true });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child.kill(); }, 600_000);
        child.once("error", (err) => { clearTimeout(timer); reject(err); });
        child.once("close", (status) => { clearTimeout(timer); if (status === 0 && !timedOut) accept(); else reject(new Error("Worker failed")); });
      }); } finally { closeSync(log); }
      const report = JSON.parse(readFileSync(join(output, "report.json"), "utf8")) as { source?: { forecastHash?: string } };
      if (report.source?.forecastHash !== cacheHash) throw new Error("Report cache hash mismatch");
    },
    result: (job) => {
      // Explicit projection: omit source paths, manifest, individual forecasts and raw race records.
      const report = JSON.parse(readFileSync(join(runs, job.id, "report.json"), "utf8")) as {
        id: string; source: { codeSha: string; dataSha: string; forecastHash: string };
        reports: { spec: { id: string }; candidates: number; performance: {
          normal: number; hits: number; hitRate: number | null; roi: number | null; net: number;
          maxLosingStreak: number; roiDayBootstrap95: number[] | null; largestPayoutShare: number | null;
        }; bankroll: { maxDrawdown: number } }[];
      };
      return { version: STUDIO_VERSION, id: report.id, mode: "retrospective-only", plan: job.plan,
        source: { codeSha: report.source.codeSha, dataSha: report.source.dataSha, forecastHash: report.source.forecastHash },
        reports: report.reports.map((r) => ({ spec: { id: r.spec.id }, candidates: r.candidates, performance: {
          normal: r.performance.normal, hits: r.performance.hits, hitRate: r.performance.hitRate, roi: r.performance.roi,
          net: r.performance.net, maxLosingStreak: r.performance.maxLosingStreak, roiDayBootstrap95: r.performance.roiDayBootstrap95,
          largestPayoutShare: r.performance.largestPayoutShare }, bankroll: { maxDrawdown: r.bankroll.maxDrawdown } })) };
    },
  });
  gateway.server.listen(port, "127.0.0.1", () => {
    console.log("Research gateway: http://127.0.0.1:" + port + "/research/v1");
    void gateway.drain();
  });
  function stop() {
    gateway.server.close(() => {
      if (!gateway.isActive()) rmdirSync(lock);
      // If a worker is active, leave the lock for manual recovery.
      process.exit(0);
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
if (process.argv[1]?.endsWith("research-studio-server.ts")) {
  try { main(); } catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; }
}
