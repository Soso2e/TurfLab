import {
  DEFAULT_PREDICTION_DESK_MODELS,
  MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
  PREDICTION_BET_PATTERNS,
  PREDICTION_RULES_DOC_PATH,
  PREDICTION_SYSTEM_PROMPT_DOC_PATH,
  TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
  buildPredictionDeskPrompt,
  evaluatePredictionChecklist,
  normalizeRaceInput,
  parsePredictionDeskOutput,
  toManualRecordPayload,
  toManualResultReviewMetadata,
  type PredictionChecklistResult,
  type PredictionDeskOutput,
  type PredictionDeskRaceInput,
} from "../../../packages/shared/src/prediction-desk";
import { DomainError, type Row } from "../../../packages/shared/src/domain";
import type { Repository } from "../../../packages/shared/src/repository";
import { recordManualFlow } from "./manual-flow";

export type PredictionDeskJobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed";

export interface PredictionDeskJob {
  job_id: string;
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
  output: PredictionDeskOutput | null;
  manual_record_payload: Row | null;
  manual_record_result: Row | null;
  learning_exclusion_hint: Row;
  error: string | null;
  worker_id: string | null;
  real_money: false;
  auto_weight_update: false;
}

export interface PredictionDeskStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

const STORAGE_KEY_JOBS = "prediction-desk-jobs";
const MAX_STORED_JOBS = 100;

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

  async status(): Promise<Row> {
    const jobs = await this.loadJobs();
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

    const job: PredictionDeskJob = {
      job_id:
        typeof input.job_id === "string" && input.job_id.trim()
          ? input.job_id.trim()
          : generateJobId(now, raceInput),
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
    const jobs = await this.loadJobs();
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("予想AIジョブが見つかりません", 404);
    if (job.status === "completed") {
      throw new DomainError("完了済みジョブは上書きできません", 409);
    }

    const parsedOutput = parsePredictionDeskOutput(
      input.output ?? input,
      job.race_input,
      job.checklist,
    );
    const selectedModel =
      typeof input.selected_model === "string" && input.selected_model.trim()
        ? input.selected_model.trim()
        : job.requested_model ?? DEFAULT_PREDICTION_DESK_MODELS[0];
    const modelSelectionLog = Array.isArray(input.model_selection_log)
      ? input.model_selection_log.filter((v): v is string => typeof v === "string")
      : [];

    const manualPayload = toManualRecordPayload(job.race_input, parsedOutput, {
      job_id: job.job_id,
      producer: job.producer,
      model: selectedModel,
      predicted_at: now,
    });

    let manualResult: Row | null = null;
    const shouldRegister = input.register_manual_record !== false;
    if (shouldRegister && options.repo) {
      manualResult = await recordManualFlow(
        options.repo,
        manualPayload,
        now,
        options.aiCashYen ?? null,
      );
    }

    job.status = "completed";
    job.completed_at = now;
    job.updated_at = now;
    job.selected_model = selectedModel;
    job.model_selection_log = modelSelectionLog;
    if (typeof input.prompt === "string" && input.prompt.trim()) {
      job.prompt = input.prompt;
    }
    job.output = parsedOutput;
    job.manual_record_payload = manualPayload;
    job.manual_record_result = manualResult;
    job.error = null;

    await this.saveJobs(jobs);
    return job;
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
      return jsonResponse(await this.status());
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
