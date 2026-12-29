import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_PREDICTION_DESK_MODELS,
  PREDICTION_RULES_DOC_PATH,
  PREDICTION_SYSTEM_PROMPT_DOC_PATH,
  buildPredictionDeskChatPrompt,
  buildPredictionDeskPrompt,
  evaluatePredictionChecklist,
  normalizeRaceInput,
  parsePredictionDeskChatOutput,
  parsePredictionDeskOutput,
  usesDistanceRiskHorse,
  toManualRecordPayload,
  type PredictionChecklistResult,
  type PredictionDeskChatMessage,
  type PredictionDeskChatOutput,
  type PredictionDeskOutput,
  type PredictionDeskRaceInput,
} from "../packages/shared/src/prediction-desk";
import type { Row } from "../packages/shared/src/domain";
import { configuredCodexModel } from "./ai-child-env";
import { predictWithCodex } from "./local-codex";
import { predictWithGemini } from "./local-gemini";
import { assertCoreOrigin, remoteCoreEnabled } from "./core-origin";
import type { RuleModelRef } from "../packages/shared/src/rule-models";
import { applyRuleModel } from "./rule-model-files";
import { runRuleTrialArm, type RuleTrialJob } from "./rule-trial-runner";
import type { FrontDeskMessage } from "../packages/shared/src/front-desk";
import { processFrontDeskJob, type FrontDeskJobInput } from "./front-desk-runner";
import type { RaceDeskMessage } from "../packages/shared/src/race-desk";
import { processRaceDeskJob, raceDeskWorkDir, type RaceDeskJobInput } from "./race-desk-runner";

export interface ModelCandidate {
  provider: "gemini" | "codex";
  model: string;
}

export interface PredictionDeskRunnerDeps {
  geminiRunner?: (
    directory: string,
    prompt: string,
    model: string,
    webSearch?: boolean,
  ) => Promise<Row>;
  codexRunner?: (
    directory: string,
    prompt: string,
    model: string,
    webSearch?: boolean,
  ) => Promise<Row>;
}

export interface PredictionDeskRunResult {
  race_input: PredictionDeskRaceInput;
  checklist: PredictionChecklistResult;
  prompt: string;
  selected_model: string;
  selected_provider: "gemini" | "codex";
  model_selection_log: string[];
  output: PredictionDeskOutput;
  manual_record_payload: Row;
}

/**
 * 既存のクォータ自動選択／フォールバック方針に合わせたモデル候補リストを返す。
 * 1. 明示指定モデル（引数 or 環境変数 TURFLAB_PREDICTION_DESK_MODEL）
 * 2. デフォルト Antigravity 候補（Helium -> Hydrogen）
 * 3. 最終フォールバック: Codex（内部で Claude Code へも自動フォールバック）
 */
export function resolvePredictionDeskModelCandidates(
  requestedModel?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): ModelCandidate[] {
  const orderedGemini: string[] = [];
  const pushUnique = (model: string | null | undefined) => {
    const trimmed = model?.trim();
    if (!trimmed) return;
    if (!orderedGemini.includes(trimmed)) orderedGemini.push(trimmed);
  };

  pushUnique(requestedModel);
  pushUnique(env.TURFLAB_PREDICTION_DESK_MODEL);
  for (const fallback of DEFAULT_PREDICTION_DESK_MODELS) {
    pushUnique(fallback);
  }

  return [
    ...orderedGemini.map((model) => ({ provider: "gemini" as const, model })),
    { provider: "codex" as const, model: configuredCodexModel(env) },
  ];
}

export async function loadPredictionDeskDocs(repoRoot = process.cwd()): Promise<{
  rulesMarkdown: string;
  systemPromptMarkdown: string;
}> {
  const [rulesMarkdown, systemPromptMarkdown] = await Promise.all([
    readFile(path.join(repoRoot, PREDICTION_RULES_DOC_PATH), "utf8"),
    readFile(path.join(repoRoot, PREDICTION_SYSTEM_PROMPT_DOC_PATH), "utf8"),
  ]);
  return { rulesMarkdown, systemPromptMarkdown };
}

export async function invokeWithQuotaFallback(params: {
  directory: string;
  prompt: string;
  candidates: ModelCandidate[];
  deps?: PredictionDeskRunnerDeps;
  webSearch?: boolean;
}): Promise<{
  raw: Row;
  selected_model: string;
  selected_provider: "gemini" | "codex";
  model_selection_log: string[];
}> {
  const geminiRunner = params.deps?.geminiRunner ?? predictWithGemini;
  const codexRunner = params.deps?.codexRunner ?? predictWithCodex;
  const log: string[] = [];
  let lastError: unknown;

  for (const candidate of params.candidates) {
    try {
      const raw =
        candidate.provider === "gemini"
          ? await geminiRunner(params.directory, params.prompt, candidate.model, params.webSearch ?? false)
          : await codexRunner(params.directory, params.prompt, candidate.model, params.webSearch ?? false);
      log.push(`${candidate.provider}:${candidate.model}:ok`);
      return {
        raw,
        selected_model: candidate.model,
        selected_provider: candidate.provider,
        model_selection_log: log,
      };
    } catch (error) {
      lastError = error;
      const code =
        error instanceof Error && error.message
          ? error.message.slice(0, 80)
          : "INVOKE_FAILED";
      log.push(`${candidate.provider}:${candidate.model}:failed(${code})`);
    }
  }

  const detail =
    lastError instanceof Error ? lastError.message : "ALL_MODELS_FAILED";
  const wrapped = new Error(`PREDICTION_DESK_ALL_MODELS_FAILED:${detail}`);
  (wrapped as Error & { model_selection_log?: string[] }).model_selection_log = log;
  throw wrapped;
}

export async function runPredictionDeskJob(params: {
  rawRaceInput: unknown;
  repoRoot?: string;
  workDir: string;
  jobId?: string;
  producer?: string;
  requestedModel?: string | null;
  /** 採用済みルールモデル。無ければ共通ルールだけ。 */
  ruleModel?: RuleModelRef | null;
  rulesMarkdown?: string;
  systemPromptMarkdown?: string;
  deps?: PredictionDeskRunnerDeps;
  env?: NodeJS.ProcessEnv;
  now?: string;
}): Promise<PredictionDeskRunResult> {
  const repoRoot = params.repoRoot ?? process.cwd();
  const raceInput = normalizeRaceInput(params.rawRaceInput);
  const checklist = evaluatePredictionChecklist(raceInput);

  const docs =
    params.rulesMarkdown && params.systemPromptMarkdown
      ? {
          rulesMarkdown: params.rulesMarkdown,
          systemPromptMarkdown: params.systemPromptMarkdown,
        }
      : await loadPredictionDeskDocs(repoRoot);

  const prompt = buildPredictionDeskPrompt({
    rulesMarkdown: await applyRuleModel(docs.rulesMarkdown, params.ruleModel, repoRoot),
    systemPromptMarkdown: docs.systemPromptMarkdown,
    raceInput,
    checklist,
  });

  const candidates = resolvePredictionDeskModelCandidates(
    params.requestedModel,
    params.env,
  );
  let invoked = await invokeWithQuotaFallback({
    directory: params.workDir,
    prompt,
    candidates,
    deps: params.deps,
  });
  // 除外馬を選んだときは1回だけ選び直させる。それでも残れば、読み取り側で外して警告を残す。
  const risky = usesDistanceRiskHorse(invoked.raw, raceInput);
  if (risky.length > 0) {
    try {
      const again = await invokeWithQuotaFallback({
        directory: path.join(params.workDir, "distance-retry"),
        prompt: `${prompt}\n\n# 選び直し\n前回の回答は、距離が合わないため除外した${risky.join("・")}番を軸・相手・買い目に使っていました。この馬を使わずに、全体を選び直してください。`,
        candidates,
        deps: params.deps,
      });
      invoked = { ...again, model_selection_log: [...invoked.model_selection_log, "distance-retry", ...again.model_selection_log] };
    } catch {
      invoked.model_selection_log.push("distance-retry:failed");
    }
  }

  const output = parsePredictionDeskOutput(invoked.raw, raceInput, checklist);
  const manualRecordPayload = toManualRecordPayload(raceInput, output, {
    job_id: params.jobId,
    producer: params.producer,
    model: invoked.selected_model,
    predicted_at: params.now ?? new Date().toISOString(),
  });

  return {
    race_input: raceInput,
    checklist,
    prompt,
    selected_model: invoked.selected_model,
    selected_provider: invoked.selected_provider,
    model_selection_log: invoked.model_selection_log,
    output,
    manual_record_payload: manualRecordPayload,
  };
}

export interface PredictionDeskChatRunResult {
  race_input: PredictionDeskRaceInput;
  checklist: PredictionChecklistResult;
  prompt: string;
  selected_model: string;
  selected_provider: "gemini" | "codex";
  model_selection_log: string[];
  chat_output: PredictionDeskChatOutput;
}

export async function runPredictionDeskChatJob(params: {
  rawRaceInput: unknown;
  currentVersion?: number | null;
  currentOutput?: PredictionDeskOutput | null;
  history?: PredictionDeskChatMessage[];
  userMessage: string;
  repoRoot?: string;
  workDir: string;
  requestedModel?: string | null;
  /** 採用済みルールモデル。無ければ共通ルールだけ。 */
  ruleModel?: RuleModelRef | null;
  rulesMarkdown?: string;
  systemPromptMarkdown?: string;
  deps?: PredictionDeskRunnerDeps;
  env?: NodeJS.ProcessEnv;
}): Promise<PredictionDeskChatRunResult> {
  const repoRoot = params.repoRoot ?? process.cwd();
  const raceInput = normalizeRaceInput(params.rawRaceInput);
  const checklist = evaluatePredictionChecklist(raceInput);

  const docs =
    params.rulesMarkdown && params.systemPromptMarkdown
      ? {
          rulesMarkdown: params.rulesMarkdown,
          systemPromptMarkdown: params.systemPromptMarkdown,
        }
      : await loadPredictionDeskDocs(repoRoot);

  const prompt = buildPredictionDeskChatPrompt({
    rulesMarkdown: await applyRuleModel(docs.rulesMarkdown, params.ruleModel, repoRoot),
    systemPromptMarkdown: docs.systemPromptMarkdown,
    raceInput,
    checklist,
    currentVersion: params.currentVersion ?? null,
    currentOutput: params.currentOutput ?? null,
    history: params.history ?? [],
    userMessage: params.userMessage,
  });

  const candidates = resolvePredictionDeskModelCandidates(
    params.requestedModel,
    params.env,
  );
  const invoked = await invokeWithQuotaFallback({
    directory: params.workDir,
    prompt,
    candidates,
    deps: params.deps,
  });

  const chatOutput = parsePredictionDeskChatOutput(invoked.raw, raceInput, checklist);
  return {
    race_input: raceInput,
    checklist,
    prompt,
    selected_model: invoked.selected_model,
    selected_provider: invoked.selected_provider,
    model_selection_log: invoked.model_selection_log,
    chat_output: chatOutput,
  };
}

export function computeBackoffMs(
  consecutiveErrors: number,
  baseMs = 3000,
  maxMs = 30_000,
): number {
  const safeBase = Math.max(500, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  if (consecutiveErrors <= 0) return safeBase;
  const factor = Math.pow(2, Math.min(consecutiveErrors - 1, 6));
  return Math.min(safeMax, Math.round(safeBase * factor));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export async function acquireWorkerLock(
  lockPath: string,
  pid = process.pid,
): Promise<{ acquired: boolean; archivedStalePid: number | null }> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  let archivedStalePid: number | null = null;
  try {
    const existing = (await readFile(lockPath, "utf8")).trim();
    const existingPid = Number(existing);
    if (existingPid > 0 && existingPid !== pid && isProcessAlive(existingPid)) {
      return { acquired: false, archivedStalePid: null };
    }
    if (existingPid > 0 && existingPid !== pid) {
      archivedStalePid = existingPid;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") throw error;
  }
  await writeFile(lockPath, `${pid}\n`, "utf8");
  return { acquired: true, archivedStalePid };
}

export async function releaseWorkerLock(
  lockPath: string,
  pid = process.pid,
): Promise<void> {
  try {
    const existing = (await readFile(lockPath, "utf8")).trim();
    if (Number(existing) === pid) {
      await unlink(lockPath);
    }
  } catch {
    // ignore missing or already-removed lock
  }
}

export async function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runWorkerLoop(params: {
  runOnce: () => Promise<boolean>;
  heartbeat?: () => Promise<void>;
  intervalMs?: number;
  maxBackoffMs?: number;
  signal?: AbortSignal;
  onError?: (error: unknown, consecutiveErrors: number, delayMs: number) => void;
  maxIterations?: number;
}): Promise<{ iterations: number; errors: number; consecutiveErrors: number }> {
  const intervalMs = Math.max(50, params.intervalMs ?? 3000);
  const maxBackoffMs = Math.max(intervalMs, params.maxBackoffMs ?? 30_000);
  let iterations = 0;
  let errors = 0;
  let consecutiveErrors = 0;

  while (!params.signal?.aborted) {
    if (params.maxIterations !== undefined && iterations >= params.maxIterations) {
      break;
    }
    iterations += 1;
    let delayMs = intervalMs;
    try {
      const processed = await params.runOnce();
      consecutiveErrors = 0;
      if (processed) {
        // 連続ジョブがある場合は即座に次を取得
        delayMs = 0;
      } else if (params.heartbeat) {
        await params.heartbeat().catch(() => {});
      }
    } catch (error) {
      errors += 1;
      consecutiveErrors += 1;
      delayMs = computeBackoffMs(consecutiveErrors, intervalMs, maxBackoffMs);
      params.onError?.(error, consecutiveErrors, delayMs);
    }

    if (params.signal?.aborted) break;
    if (params.maxIterations !== undefined && iterations >= params.maxIterations) {
      break;
    }
    if (delayMs > 0) {
      await sleepWithAbort(delayMs, params.signal);
    }
  }

  return { iterations, errors, consecutiveErrors };
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      output: { type: "string" },
      "work-dir": { type: "string" },
      model: { type: "string" },
      worker: { type: "boolean" },
      loop: { type: "boolean" },
      "interval-ms": { type: "string", default: "3000" },
      "worker-id": { type: "string", default: "local-prediction-desk" },
      origin: { type: "string", default: "http://127.0.0.1:8787" },
      "data-home": { type: "string" },
      "remote-core": { type: "boolean" },
      "register-manual": { type: "boolean" },
    },
  });

  const workDir = path.resolve(
    values["work-dir"] ?? path.join(process.cwd(), ".tmp", "prediction-desk"),
  );
  await mkdir(workDir, { recursive: true });

  if (values.worker) {
    const dataHome = path.resolve(
      values["data-home"] ?? path.join(process.env.LOCALAPPDATA ?? ".", "TurfLab"),
    );
    const coreOrigin = assertCoreOrigin(
      values.origin!,
      remoteCoreEnabled(values["remote-core"]),
    );
    const vars = await readFile(path.join(dataHome, ".dev.vars"), "utf8");
    const token = vars.match(
      /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
    )?.[1];
    if (!token) throw new Error("API_TOKEN_MISSING");

    const api = async (route: string, body?: unknown) => {
      const response = await fetch(`${coreOrigin}/api${route}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`CORE_HTTP_${response.status}`);
      }
      return (await response.json()) as Record<string, unknown>;
    };

    const intervalMs = Math.max(1000, Number(values["interval-ms"] ?? 3000) || 3000);

    // 総合窓口の依頼を1件処理する。窓口側の不調で予想の処理を止めない。
    const runFrontDesk = async (): Promise<boolean> => {
      const front = await api("/front-desk/jobs/claim", { worker_id: values["worker-id"] }).catch(() => null);
      if (!front?.job) return false;
      const outcome = await processFrontDeskJob(front.job as FrontDeskJobInput, {
        api: async (route, body) => (await api(route, body)) as Row,
        exchange: path.join(dataHome, "local-predictions", "exchange"),
        workDir: path.join(workDir, "front-desk"),
        history: (front.history ?? []) as FrontDeskMessage[],
        requestedModel: values.model,
      });
      console.log(JSON.stringify(outcome));
      return true;
    };

    // レース窓口（1レース専用）の依頼を1件処理する。
    const runRaceDesk = async (): Promise<boolean> => {
      const claimed = await api("/race-desk/jobs/claim", { worker_id: values["worker-id"] }).catch(() => null);
      if (!claimed?.job) return false;
      const outcome = await processRaceDeskJob(claimed.job as RaceDeskJobInput, {
        api: async (route, body) => (await api(route, body)) as Row,
        exchange: path.join(dataHome, "local-predictions", "exchange"),
        workDir: raceDeskWorkDir(workDir),
        history: (claimed.history ?? []) as RaceDeskMessage[],
        requestedModel: values.model,
        webLeft: Number(claimed.web_left ?? 0),
      });
      console.log(JSON.stringify(outcome));
      return true;
    };

    const runOnce = async (): Promise<boolean> => {
      if (await runFrontDesk() || await runRaceDesk()) return true;
      const claimed = await api("/prediction-desk/jobs/claim", {
        worker_id: values["worker-id"],
        capabilities: ["rule_trial"],
      });
      const job = claimed.job as Record<string, unknown> | null;
      if (!job) {
        if (!values.loop) {
          console.log(JSON.stringify({ status: "idle" }));
        }
        return false;
      }

      const jobId = String(job.job_id);
      const isChat = job.kind === "chat";
      if (job.kind === "rule_trial") {
        const result = await runRuleTrialArm({
          job: job as unknown as RuleTrialJob,
          docs: await loadPredictionDeskDocs(),
          workDir: path.join(workDir, `rule-trial-${jobId.replace(/[^\p{L}\p{N}.-]+/gu, "_")}`),
          ledgerRoot: path.join(dataHome, "prediction-desk", "rule-trials"),
          invoke: predictWithGemini,
        });
        const arm = await api(`/prediction-desk/rule-trials/${result.route}`, result.body);
        console.log(JSON.stringify({ status: arm.status, kind: "rule_trial", job_id: jobId, error: arm.error ?? null }));
        return true;
      }
      try {
        if (isChat) {
          const raceKey = typeof job.race_key === "string" ? job.race_key : "";
          let currentOutput: PredictionDeskOutput | null = null;
          if (raceKey && typeof job.base_version === "number") {
            const session = await api(
              `/prediction-desk/sessions?race_key=${encodeURIComponent(raceKey)}`,
            );
            const revisions = Array.isArray(session.revisions)
              ? (session.revisions as Array<{ version?: number; output?: PredictionDeskOutput }>)
              : [];
            const baseRev = revisions.find((r) => r.version === job.base_version);
            currentOutput = baseRev?.output ?? null;
          }
          const result = await runPredictionDeskChatJob({
            rawRaceInput: job.race_input,
            currentVersion: typeof job.base_version === "number" ? job.base_version : null,
            currentOutput,
            history: Array.isArray(job.chat_history_snapshot)
              ? (job.chat_history_snapshot as PredictionDeskChatMessage[])
              : [],
            userMessage: typeof job.user_message === "string" ? job.user_message : "",
            workDir: path.join(workDir, jobId),
            requestedModel:
              typeof job.requested_model === "string" ? job.requested_model : values.model,
            ruleModel: (job.rule_model as RuleModelRef | null | undefined) ?? null,
          });
          const completed = await api(
            `/prediction-desk/jobs/${encodeURIComponent(jobId)}/complete`,
            {
              chat_output: result.chat_output,
              prompt: result.prompt,
              selected_model: result.selected_model,
              model_selection_log: result.model_selection_log,
              register_manual_record: job.register_manual_record === true,
            },
          );
          console.log(
            JSON.stringify({
              status: "completed",
              kind: "chat",
              job_id: jobId,
              selected_model: result.selected_model,
              revised: result.chat_output.revised,
              completed,
            }),
          );
        } else {
          const result = await runPredictionDeskJob({
            rawRaceInput: job.race_input,
            workDir: path.join(workDir, jobId),
            jobId,
            producer: typeof job.producer === "string" ? job.producer : "prediction-desk",
            requestedModel:
              typeof job.requested_model === "string" ? job.requested_model : values.model,
            ruleModel: (job.rule_model as RuleModelRef | null | undefined) ?? null,
          });
          const completed = await api(
            `/prediction-desk/jobs/${encodeURIComponent(jobId)}/complete`,
            {
              output: result.output,
              prompt: result.prompt,
              selected_model: result.selected_model,
              model_selection_log: result.model_selection_log,
              register_manual_record:
                values["register-manual"] !== false &&
                job.register_manual_record !== false,
            },
          );
          console.log(
            JSON.stringify({
              status: "completed",
              kind: "predict",
              job_id: jobId,
              selected_model: result.selected_model,
              completed,
            }),
          );
        }
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const log =
          error && typeof error === "object" && "model_selection_log" in error
            ? (error as { model_selection_log?: string[] }).model_selection_log ?? []
            : [];
        await api(`/prediction-desk/jobs/${encodeURIComponent(jobId)}/fail`, {
          error: message,
          model_selection_log: log,
        }).catch(() => {});
        if (!values.loop) throw error;
        console.error(JSON.stringify({ status: "failed", job_id: jobId, error: message }));
        return true;
      }
    };

    if (values.loop) {
      const lockPath = path.join(dataHome, "prediction-desk", "worker.lock");
      const lock = await acquireWorkerLock(lockPath);
      if (!lock.acquired) {
        throw new Error(`PREDICTION_DESK_WORKER_ALREADY_RUNNING(${lockPath})`);
      }
      if (lock.archivedStalePid !== null) {
        console.log(
          JSON.stringify({
            status: "recovered_stale_lock",
            stale_pid: lock.archivedStalePid,
          }),
        );
      }
      const controller = new AbortController();
      const onSignal = (signal: NodeJS.Signals) => {
        console.log(
          JSON.stringify({
            status: "stopping",
            worker_id: values["worker-id"],
            signal,
          }),
        );
        controller.abort();
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);

      console.log(
        JSON.stringify({
          status: "started",
          worker_id: values["worker-id"],
          interval_ms: intervalMs,
          pid: process.pid,
        }),
      );
      try {
        await runWorkerLoop({
          runOnce,
          heartbeat: async () => {
            const hb = await api("/prediction-desk/worker/heartbeat", {
              worker_id: values["worker-id"],
            });
            if (typeof hb.requeued_stale_count === "number" && hb.requeued_stale_count > 0) {
              console.log(
                JSON.stringify({
                  status: "requeued_stale_jobs",
                  count: hb.requeued_stale_count,
                  job_ids: hb.requeued_job_ids ?? [],
                }),
              );
            }
          },
          intervalMs,
          maxBackoffMs: 30_000,
          signal: controller.signal,
          onError: (err, consecutiveErrors, delayMs) => {
            console.error(
              JSON.stringify({
                status: "loop_error",
                consecutive_errors: consecutiveErrors,
                next_retry_ms: delayMs,
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          },
        });
      } finally {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        await releaseWorkerLock(lockPath);
        console.log(
          JSON.stringify({
            status: "stopped",
            worker_id: values["worker-id"],
          }),
        );
      }
      return;
    }

    await runOnce();
    return;
  }

  if (!values.input) {
    throw new Error("--input <race-input.json> または --worker を指定してください");
  }
  const rawText = await readFile(path.resolve(values.input), "utf8");
  const rawRaceInput = JSON.parse(rawText);
  const result = await runPredictionDeskJob({
    rawRaceInput,
    workDir,
    requestedModel: values.model,
  });

  if (values.output) {
    const outPath = path.resolve(values.output);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(result, null, 2), "utf8");
  }
  console.log(JSON.stringify(result, null, 2));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
