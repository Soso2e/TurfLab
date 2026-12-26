import {
  DEFAULT_PREDICTION_DESK_MODELS,
  MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
  PREDICTION_BET_PATTERNS,
  PREDICTION_RULES_DOC_PATH,
  PREDICTION_SYSTEM_PROMPT_DOC_PATH,
  TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
  buildPredictionDeskChatPrompt,
  buildPredictionDeskPrompt,
  evaluatePredictionChecklist,
  normalizeRaceInput,
  parsePredictionDeskChatOutput,
  parsePredictionDeskOutput,
  predictionDeskRaceKey,
  summarizePredictionOutput,
  toManualRecordPayload,
  toManualResultReviewMetadata,
  type PredictionChecklistResult,
  type PredictionDeskChatMessage,
  type PredictionDeskJobKind,
  type PredictionDeskOutput,
  type PredictionDeskRaceInput,
  type PredictionDeskRevision,
} from "../../../packages/shared/src/prediction-desk";
import { DomainError, type Row } from "../../../packages/shared/src/domain";
import type { Repository } from "../../../packages/shared/src/repository";
import { recordManualFlow } from "./manual-flow";

export type PredictionDeskJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed";

export interface PredictionDeskRunnerStatus {
  online: boolean;
  last_seen_at: string | null;
  worker_id: string | null;
  stale_after_ms: number;
}

export interface PredictionDeskJob {
  job_id: string;
  kind: PredictionDeskJobKind;
  race_key: string;
  status: PredictionDeskJobStatus;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  producer: string;
  requested_model: string | null;
  selected_model: string | null;
  model_selection_log: string[];
  race_input: PredictionDeskRaceInput;
  checklist: PredictionChecklistResult;
  rules_doc_path: string;
  system_prompt_doc_path: string;
  prompt: string | null;
  user_message: string | null;
  base_version: number | null;
  revision_version: number | null;
  chat_history_snapshot: PredictionDeskChatMessage[];
  assistant_reply: string | null;
  revised: boolean;
  register_manual_record: boolean;
  output: PredictionDeskOutput | null;
  manual_record_payload: Row | null;
  manual_record_result: Row | null;
  learning_exclusion_hint: Row;
  error: string | null;
  worker_id: string | null;
  real_money: false;
  auto_weight_update: false;
}

export interface PredictionDeskSession {
  race_key: string;
  messages: PredictionDeskChatMessage[];
  revisions: PredictionDeskRevision[];
  updated_at: string;
}

export interface PredictionDeskStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

const STORAGE_KEY_JOBS = "prediction-desk-jobs";
const STORAGE_KEY_SESSIONS = "prediction-desk-sessions";
const STORAGE_KEY_RUNNER = "prediction-desk-runner";
const MAX_STORED_JOBS = 100;
const RUNNER_STALE_AFTER_MS = 30_000;

const FALLBACK_RULES_NOTICE =
  "（注）実行時はリポジトリの docs/prediction-rules.md を必ず読み込んで適用してください。";
const FALLBACK_SYSTEM_PROMPT_NOTICE =
  "（注）実行時はリポジトリの docs/prediction-system-prompt.md を必ず読み込んで適用してください。";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DomainError("JSONの形式が不正です", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DomainError("リクエストボディはJSONオブジェクトが必要です", 400);
  }
  return parsed as Record<string, unknown>;
}

function generateJobId(now: string, race: PredictionDeskRaceInput): string {
  const stamp = now.replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 8);
  return `desk-${race.date_jst}-${race.race_no}r-${stamp}-${rand}`;
}

export class PredictionDeskStore {
  constructor(private storage: PredictionDeskStorage) {}

  private async loadJobs(): Promise<PredictionDeskJob[]> {
    const jobs = await this.storage.get<PredictionDeskJob[]>(STORAGE_KEY_JOBS);
    return Array.isArray(jobs) ? jobs : [];
  }

  private async saveJobs(jobs: PredictionDeskJob[]): Promise<void> {
    const trimmed = jobs.slice(0, MAX_STORED_JOBS);
    await this.storage.put(STORAGE_KEY_JOBS, trimmed);
  }

  private async loadSessions(): Promise<Record<string, PredictionDeskSession>> {
    const sessions = await this.storage.get<Record<string, PredictionDeskSession>>(
      STORAGE_KEY_SESSIONS,
    );
    return sessions && typeof sessions === "object" ? sessions : {};
  }

  private async saveSessions(
    sessions: Record<string, PredictionDeskSession>,
  ): Promise<void> {
    await this.storage.put(STORAGE_KEY_SESSIONS, sessions);
  }

  private async recordHeartbeat(
    workerId: string,
    now: string,
  ): Promise<PredictionDeskRunnerStatus> {
    await this.storage.put(STORAGE_KEY_RUNNER, {
      worker_id: workerId,
      last_seen_at: now,
    });
    return {
      online: true,
      last_seen_at: now,
      worker_id: workerId,
      stale_after_ms: RUNNER_STALE_AFTER_MS,
    };
  }

  async runnerStatus(
    now = new Date().toISOString(),
  ): Promise<PredictionDeskRunnerStatus> {
    const raw = await this.storage.get<{
      worker_id?: string | null;
      last_seen_at?: string | null;
    }>(STORAGE_KEY_RUNNER);
    const lastSeenAt = typeof raw?.last_seen_at === "string" ? raw.last_seen_at : null;
    const workerId = typeof raw?.worker_id === "string" ? raw.worker_id : null;
    const online =
      lastSeenAt !== null &&
      Number.isFinite(Date.parse(lastSeenAt)) &&
      Date.parse(now) - Date.parse(lastSeenAt) <= RUNNER_STALE_AFTER_MS;
    return {
      online,
      last_seen_at: lastSeenAt,
      worker_id: workerId,
      stale_after_ms: RUNNER_STALE_AFTER_MS,
    };
  }

  async status(now = new Date().toISOString()): Promise<Row> {
    const [jobs, runner] = await Promise.all([
      this.loadJobs(),
      this.runnerStatus(now),
    ]);
    const counts = {
      total: jobs.length,
      queued: jobs.filter((j) => j.status === "queued").length,
      running: jobs.filter((j) => j.status === "running").length,
      completed: jobs.filter((j) => j.status === "completed").length,
      failed: jobs.filter((j) => j.status === "failed").length,
    };
    return {
      ok: true,
      rules_doc_path: PREDICTION_RULES_DOC_PATH,
      system_prompt_doc_path: PREDICTION_SYSTEM_PROMPT_DOC_PATH,
      default_models: [...DEFAULT_PREDICTION_DESK_MODELS],
      bet_patterns: [...PREDICTION_BET_PATTERNS],
      trio_payout_exclusion_threshold_yen: TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
      model_weight_update_min_unused_races: MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
      real_money: false,
      auto_weight_update: false,
      counts,
      runner: runner as unknown as Row,
    };
  }

  async getSession(
    raceKey: string,
    now = new Date().toISOString(),
  ): Promise<Record<string, unknown>> {
    const [sessions, jobs, runner] = await Promise.all([
      this.loadSessions(),
      this.loadJobs(),
      this.runnerStatus(now),
    ]);
    const session = sessions[raceKey] ?? {
      race_key: raceKey,
      messages: [],
      revisions: [],
      updated_at: now,
    };
    const raceJobs = jobs.filter((j) => (j.race_key ?? predictionDeskRaceKey(j.race_input)) === raceKey);
    const activeJob =
      raceJobs.find((j) => j.status === "queued" || j.status === "running") ?? null;
    const latestJob = raceJobs[0] ?? null;
    return {
      race_key: raceKey,
      messages: session.messages,
      revisions: session.revisions,
      active_job: activeJob,
      latest_job: latestJob,
      jobs: raceJobs.slice(0, 20),
      runner,
      real_money: false,
      auto_weight_update: false,
    };
  }

  preview(input: Record<string, unknown>): Record<string, unknown> {
    const raceInput = normalizeRaceInput(input.race_input ?? input.race ?? input);
    const checklist = evaluatePredictionChecklist(raceInput);
    const rulesMarkdown =
      typeof input.rules_markdown === "string" && input.rules_markdown.trim()
        ? input.rules_markdown
        : FALLBACK_RULES_NOTICE;
    const systemPromptMarkdown =
      typeof input.system_prompt_markdown === "string" &&
      input.system_prompt_markdown.trim()
        ? input.system_prompt_markdown
        : FALLBACK_SYSTEM_PROMPT_NOTICE;
    const prompt = buildPredictionDeskPrompt({
      rulesMarkdown,
      systemPromptMarkdown,
      raceInput,
      checklist,
    });
    return {
      race_input: raceInput,
      checklist,
      learning_exclusion_hint: toManualResultReviewMetadata(raceInput),
      prompt,
      real_money: false,
      auto_weight_update: false,
    };
  }

  async createJob(
    input: Record<string, unknown>,
    now = new Date().toISOString(),
  ): Promise<PredictionDeskJob> {
    const raceInput = normalizeRaceInput(input.race_input ?? input.race ?? input);
    const checklist = evaluatePredictionChecklist(raceInput);
    const rulesMarkdown =
      typeof input.rules_markdown === "string" && input.rules_markdown.trim()
        ? input.rules_markdown
        : null;
    const systemPromptMarkdown =
      typeof input.system_prompt_markdown === "string" &&
      input.system_prompt_markdown.trim()
        ? input.system_prompt_markdown
        : null;
    const prompt =
      rulesMarkdown && systemPromptMarkdown
        ? buildPredictionDeskPrompt({
            rulesMarkdown,
            systemPromptMarkdown,
            raceInput,
            checklist,
          })
        : null;

    const raceKey = predictionDeskRaceKey(raceInput);
    const kind: PredictionDeskJobKind =
      input.kind === "chat" ? "chat" : "predict";

    const job: PredictionDeskJob = {
      job_id:
        typeof input.job_id === "string" && input.job_id.trim()
          ? input.job_id.trim()
          : generateJobId(now, raceInput),
      kind,
      race_key: raceKey,
      status: "queued",
      created_at: now,
      updated_at: now,
      started_at: null,
      completed_at: null,
      producer:
        typeof input.producer === "string" && input.producer.trim()
          ? input.producer.trim()
          : "prediction-desk",
      requested_model:
        typeof input.model === "string" && input.model.trim()
          ? input.model.trim()
          : null,
      selected_model: null,
      model_selection_log: [],
      race_input: raceInput,
      checklist,
      rules_doc_path: PREDICTION_RULES_DOC_PATH,
      system_prompt_doc_path: PREDICTION_SYSTEM_PROMPT_DOC_PATH,
      prompt,
      user_message: null,
      base_version: null,
      revision_version: null,
      chat_history_snapshot: [],
      assistant_reply: null,
      revised: false,
      register_manual_record: input.register_manual_record !== false,
      output: null,
      manual_record_payload: null,
      manual_record_result: null,
      learning_exclusion_hint: toManualResultReviewMetadata(
        raceInput,
      ) as unknown as Row,
      error: null,
      worker_id: null,
      real_money: false,
      auto_weight_update: false,
    };

    const jobs = await this.loadJobs();
    if (jobs.some((j) => j.job_id === job.job_id)) {
      throw new DomainError(`同job_id(${job.job_id})が既に存在します`, 409);
    }
    jobs.unshift(job);
    await this.saveJobs(jobs);
    return job;
  }

  async createChatJob(
    input: Record<string, unknown>,
    now = new Date().toISOString(),
  ): Promise<{ job: PredictionDeskJob; session: PredictionDeskSession }> {
    const message =
      typeof input.message === "string" ? input.message.trim() : "";
    if (!message) {
      throw new DomainError("message（質問・反論・条件変更）が必要です", 400);
    }

    const sessions = await this.loadSessions();
    const jobs = await this.loadJobs();

    let raceInput: PredictionDeskRaceInput;
    if (input.race_input ?? input.race) {
      raceInput = normalizeRaceInput(input.race_input ?? input.race);
    } else if (typeof input.race_key === "string" && input.race_key.trim()) {
      const latestForRace = jobs.find(
        (j) => (j.race_key ?? predictionDeskRaceKey(j.race_input)) === input.race_key,
      );
      if (!latestForRace) {
        throw new DomainError("対象レースの予想データが見つかりません。先に予想を実行してください", 404);
      }
      raceInput = latestForRace.race_input;
    } else {
      throw new DomainError("race_input または race_key が必要です", 400);
    }

    const raceKey = predictionDeskRaceKey(raceInput);
    const checklist = evaluatePredictionChecklist(raceInput);
    const existingSession = sessions[raceKey] ?? {
      race_key: raceKey,
      messages: [],
      revisions: [],
      updated_at: now,
    };

    const latestRevision =
      existingSession.revisions[existingSession.revisions.length - 1] ?? null;

    const jobId =
      typeof input.job_id === "string" && input.job_id.trim()
        ? input.job_id.trim()
        : `chat-${generateJobId(now, raceInput)}`;

    if (jobs.some((j) => j.job_id === jobId)) {
      throw new DomainError(`同job_id(${jobId})が既に存在します`, 409);
    }

    const historySnapshot = [...existingSession.messages];
    const userMsg: PredictionDeskChatMessage = {
      id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      content: message,
      job_id: jobId,
      version: null,
      model: null,
      created_at: now,
    };
    existingSession.messages.push(userMsg);
    existingSession.updated_at = now;
    sessions[raceKey] = existingSession;

    const rulesMarkdown =
      typeof input.rules_markdown === "string" && input.rules_markdown.trim()
        ? input.rules_markdown
        : null;
    const systemPromptMarkdown =
      typeof input.system_prompt_markdown === "string" &&
      input.system_prompt_markdown.trim()
        ? input.system_prompt_markdown
        : null;

    const prompt =
      rulesMarkdown && systemPromptMarkdown
        ? buildPredictionDeskChatPrompt({
            rulesMarkdown,
            systemPromptMarkdown,
            raceInput,
            checklist,
            currentVersion: latestRevision?.version ?? null,
            currentOutput: latestRevision?.output ?? null,
            history: historySnapshot,
            userMessage: message,
          })
        : null;

    const job: PredictionDeskJob = {
      job_id: jobId,
      kind: "chat",
      race_key: raceKey,
      status: "queued",
      created_at: now,
      updated_at: now,
      started_at: null,
      completed_at: null,
      producer:
        typeof input.producer === "string" && input.producer.trim()
          ? input.producer.trim()
          : "prediction-desk",
      requested_model:
        typeof input.model === "string" && input.model.trim()
          ? input.model.trim()
          : null,
      selected_model: null,
      model_selection_log: [],
      race_input: raceInput,
      checklist,
      rules_doc_path: PREDICTION_RULES_DOC_PATH,
      system_prompt_doc_path: PREDICTION_SYSTEM_PROMPT_DOC_PATH,
      prompt,
      user_message: message,
      base_version: latestRevision?.version ?? null,
      revision_version: null,
      chat_history_snapshot: historySnapshot,
      assistant_reply: null,
      revised: false,
      register_manual_record: input.register_manual_record === true,
      output: null,
      manual_record_payload: null,
      manual_record_result: null,
      learning_exclusion_hint: toManualResultReviewMetadata(
        raceInput,
      ) as unknown as Row,
      error: null,
      worker_id: null,
      real_money: false,
      auto_weight_update: false,
    };

    jobs.unshift(job);
    await Promise.all([this.saveJobs(jobs), this.saveSessions(sessions)]);
    return { job, session: existingSession };
  }

  async listJobs(statusFilter?: string | null): Promise<PredictionDeskJob[]> {
    const jobs = await this.loadJobs();
    if (!statusFilter) return jobs;
    return jobs.filter((j) => j.status === statusFilter);
  }

  async getJob(jobId: string): Promise<PredictionDeskJob> {
    const jobs = await this.loadJobs();
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("予想AIジョブが見つかりません", 404);
    return job;
  }

  async claimNext(
    workerId = "local-worker",
    now = new Date().toISOString(),
  ): Promise<PredictionDeskJob | null> {
    await this.recordHeartbeat(workerId, now);
    const jobs = await this.loadJobs();
    const target = [...jobs].reverse().find((j) => j.status === "queued");
    if (!target) return null;
    target.status = "running";
    target.started_at = now;
    target.updated_at = now;
    target.worker_id = workerId;
    await this.saveJobs(jobs);
    return target;
  }

  async completeJob(
    jobId: string,
    input: Record<string, unknown>,
    options: {
      repo?: Repository;
      aiCashYen?: number | null;
      now?: string;
    } = {},
  ): Promise<PredictionDeskJob> {
    const now = options.now ?? new Date().toISOString();
    const [jobs, sessions] = await Promise.all([
      this.loadJobs(),
      this.loadSessions(),
    ]);
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("予想AIジョブが見つかりません", 404);
    if (job.status === "completed") {
      throw new DomainError("完了済みジョブは上書きできません", 409);
    }

    const raceKey = job.race_key ?? predictionDeskRaceKey(job.race_input);
    const session: PredictionDeskSession = sessions[raceKey] ?? {
      race_key: raceKey,
      messages: [],
      revisions: [],
      updated_at: now,
    };

    const selectedModel =
      typeof input.selected_model === "string" && input.selected_model.trim()
        ? input.selected_model.trim()
        : job.requested_model ?? DEFAULT_PREDICTION_DESK_MODELS[0];
    const modelSelectionLog = Array.isArray(input.model_selection_log)
      ? input.model_selection_log.filter((v): v is string => typeof v === "string")
      : [];

    const isChat = job.kind === "chat";
    let parsedOutput: PredictionDeskOutput | null = null;
    let reply = "";
    let revised = false;

    if (isChat) {
      const chatParsed = parsePredictionDeskChatOutput(
        input.chat_output ?? input,
        job.race_input,
        job.checklist,
      );
      reply = chatParsed.reply;
      revised = chatParsed.revised && chatParsed.output !== null;
      parsedOutput = chatParsed.output;
    } else {
      parsedOutput = parsePredictionDeskOutput(
        input.output ?? input,
        job.race_input,
        job.checklist,
      );
      revised = true;
    }

    let manualPayload: Row | null = null;
    let manualResult: Row | null = null;
    let revisionVersion: number | null = null;

    if (parsedOutput) {
      revisionVersion = session.revisions.length + 1;
      manualPayload = toManualRecordPayload(job.race_input, parsedOutput, {
        job_id: job.job_id,
        producer: job.producer,
        model: selectedModel,
        predicted_at: now,
        operation_prefix: `${job.job_id}:v${revisionVersion}`,
      });

      const shouldRegister =
        typeof input.register_manual_record === "boolean"
          ? input.register_manual_record
          : job.register_manual_record !== false;

      if (shouldRegister && options.repo) {
        manualResult = await recordManualFlow(
          options.repo,
          manualPayload,
          now,
          options.aiCashYen ?? null,
        );
      }

      if (!isChat) {
        reply = summarizePredictionOutput(parsedOutput, revisionVersion);
      }

      const revision: PredictionDeskRevision = {
        version: revisionVersion,
        job_id: job.job_id,
        kind: isChat ? "chat" : "predict",
        prompt_summary: job.user_message ?? null,
        reply,
        output: parsedOutput,
        manual_record_payload: manualPayload,
        manual_record_result: manualResult,
        selected_model: selectedModel,
        created_at: now,
      };
      session.revisions.push(revision);
    }

    session.messages.push({
      id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      role: "assistant",
      content: reply,
      job_id: job.job_id,
      version: revisionVersion,
      model: selectedModel,
      created_at: now,
    });
    session.updated_at = now;
    sessions[raceKey] = session;

    job.status = "completed";
    job.completed_at = now;
    job.updated_at = now;
    job.selected_model = selectedModel;
    job.model_selection_log = modelSelectionLog;
    if (typeof input.prompt === "string" && input.prompt.trim()) {
      job.prompt = input.prompt;
    }
    job.output = parsedOutput;
    job.assistant_reply = reply;
    job.revised = revised;
    job.revision_version = revisionVersion;
    job.manual_record_payload = manualPayload;
    job.manual_record_result = manualResult;
    job.error = null;

    await Promise.all([this.saveJobs(jobs), this.saveSessions(sessions)]);
    return job;
  }

  async registerRevisionToManual(
    input: Record<string, unknown>,
    options: {
      repo?: Repository;
      aiCashYen?: number | null;
      now?: string;
    } = {},
  ): Promise<PredictionDeskRevision> {
    const now = options.now ?? new Date().toISOString();
    const raceKey = typeof input.race_key === "string" ? input.race_key.trim() : "";
    const version = Number(input.version);
    if (!raceKey) {
      throw new DomainError("race_keyが必要です", 400);
    }
    if (!Number.isInteger(version) || version < 1) {
      throw new DomainError("versionは1以上の整数が必要です", 400);
    }
    if (!options.repo) {
      throw new DomainError("manual record登録用リポジトリが利用できません", 500);
    }

    const sessions = await this.loadSessions();
    const session = sessions[raceKey];
    if (!session) {
      throw new DomainError("対象レースのセッションが見つかりません", 404);
    }
    const revision = session.revisions.find((r) => r.version === version);
    if (!revision) {
      throw new DomainError(`v${version}の予想版が見つかりません`, 404);
    }

    const result = await recordManualFlow(
      options.repo,
      revision.manual_record_payload,
      now,
      options.aiCashYen ?? null,
    );
    revision.manual_record_result = result;
    session.updated_at = now;
    await this.saveSessions(sessions);
    return revision;
  }

  async failJob(
    jobId: string,
    input: Record<string, unknown>,
    now = new Date().toISOString(),
  ): Promise<PredictionDeskJob> {
    const jobs = await this.loadJobs();
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("予想AIジョブが見つかりません", 404);
    if (job.status === "completed") {
      throw new DomainError("完了済みジョブは失敗に変更できません", 409);
    }

    job.status = "failed";
    job.updated_at = now;
    job.error =
      typeof input.error === "string" && input.error.trim()
        ? input.error.trim().slice(0, 500)
        : "PREDICTION_DESK_FAILED";
    if (Array.isArray(input.model_selection_log)) {
      job.model_selection_log = input.model_selection_log.filter(
        (v): v is string => typeof v === "string",
      );
    }
    await this.saveJobs(jobs);
    return job;
  }

  async route(
    request: Request,
    context: {
      repo?: Repository;
      aiCashYen?: number | null;
      now?: string;
    } = {},
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;
    const now = context.now ?? new Date().toISOString();

    if (pathname === "/api/prediction-desk/status" && method === "GET") {
      return jsonResponse(await this.status(now));
    }

    if (pathname === "/api/prediction-desk/sessions" && method === "GET") {
      const raceKeyParam = url.searchParams.get("race_key");
      const date = url.searchParams.get("date");
      const track = url.searchParams.get("track");
      const raceNo = url.searchParams.get("race_no");
      const raceKey =
        raceKeyParam?.trim() ||
        (date && track && raceNo ? `${date}|${track}|${raceNo}` : "");
      if (!raceKey) {
        throw new DomainError("race_key または date/track/race_no が必要です", 400);
      }
      return jsonResponse(await this.getSession(raceKey, now));
    }

    if (pathname === "/api/prediction-desk/chat" && method === "POST") {
      const input = await readJsonBody(request);
      const result = await this.createChatJob(input, now);
      return jsonResponse(result, 201);
    }

    if (pathname === "/api/prediction-desk/revisions/register" && method === "POST") {
      const input = await readJsonBody(request);
      const revision = await this.registerRevisionToManual(input, {
        ...context,
        now,
      });
      return jsonResponse({ revision });
    }

    if (pathname === "/api/prediction-desk/worker/heartbeat" && method === "POST") {
      const input = await readJsonBody(request);
      const workerId =
        typeof input.worker_id === "string" && input.worker_id.trim()
          ? input.worker_id.trim()
          : "local-worker";
      return jsonResponse({ runner: await this.recordHeartbeat(workerId, now) });
    }

    if (pathname === "/api/prediction-desk/preview" && method === "POST") {
      const input = await readJsonBody(request);
      return jsonResponse(this.preview(input));
    }

    if (pathname === "/api/prediction-desk/jobs" && method === "GET") {
      const statusFilter = url.searchParams.get("status");
      return jsonResponse({ jobs: await this.listJobs(statusFilter) });
    }

    if (pathname === "/api/prediction-desk/jobs" && method === "POST") {
      const input = await readJsonBody(request);
      const job = await this.createJob(input, now);
      return jsonResponse(job, 201);
    }

    if (pathname === "/api/prediction-desk/jobs/claim" && method === "POST") {
      const input = await readJsonBody(request);
      const workerId =
        typeof input.worker_id === "string" && input.worker_id.trim()
          ? input.worker_id.trim()
          : "local-worker";
      const job = await this.claimNext(workerId, now);
      return jsonResponse({ job });
    }

    const jobMatch = pathname.match(/^\/api\/prediction-desk\/jobs\/([^/]+)$/);
    if (jobMatch && method === "GET") {
      return jsonResponse(await this.getJob(decodeURIComponent(jobMatch[1])));
    }

    const completeMatch = pathname.match(
      /^\/api\/prediction-desk\/jobs\/([^/]+)\/complete$/,
    );
    if (completeMatch && method === "POST") {
      const input = await readJsonBody(request);
      const job = await this.completeJob(
        decodeURIComponent(completeMatch[1]),
        input,
        context,
      );
      return jsonResponse(job);
    }

    const failMatch = pathname.match(
      /^\/api\/prediction-desk\/jobs\/([^/]+)\/fail$/,
    );
    if (failMatch && method === "POST") {
      const input = await readJsonBody(request);
      const job = await this.failJob(
        decodeURIComponent(failMatch[1]),
        input,
        now,
      );
      return jsonResponse(job);
    }

    return jsonResponse({ error: "予想AI窓口のルートが見つかりません" }, 404);
  }
}
