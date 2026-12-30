import {
  DEFAULT_PREDICTION_DESK_MODELS,
  MODEL_WEIGHT_UPDATE_MIN_UNUSED_RACES,
  PREDICTION_BET_PATTERNS,
  PREDICTION_RULES_DOC_PATH,
  PREDICTION_SYSTEM_PROMPT_DOC_PATH,
  TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN,
  buildPredictionComparison,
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
  type AppliedRuleModel,
  type PredictionChecklistResult,
  type PredictionDeskChatMessage,
  type PredictionDeskComparisonSummary,
  type PredictionDeskFetchResult,
  type PredictionDeskHorseInput,
  type PredictionDeskJobKind,
  type PredictionDeskOutput,
  type PredictionDeskRaceInput,
  type PredictionDeskRevision,
  type PredictionDeskSourceSummary,
} from "../../../packages/shared/src/prediction-desk";
import { DomainError, type Row } from "../../../packages/shared/src/domain";
import {
  collectPastRuns, conditionScores, FORM_MIN_KNOWN, INDEX_NOTE, PAST_FORM_VERSION, pastFormFields, supportsIndex,
} from "../../../packages/shared/src/past-form";
import type { Repository } from "../../../packages/shared/src/repository";
import { normalizeTrackName } from "../../../packages/shared/src/course-catalog";
import {
  RULE_MODEL_REGISTRY,
  selectRuleModels,
  type RuleModelRegistry,
  type RuleModelSelection,
} from "../../../packages/shared/src/rule-models";
import { recordManualFlow } from "./manual-flow";
import { RuleTrialStore } from "./rule-trials";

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
  requeued_stale_count?: number;
  last_requeued_at?: string | null;
}

export interface PredictionDeskJob {
  job_id: string;
  kind: PredictionDeskJobKind;
  batch_id?: string | null;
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
  /** 適用したルールモデル（AIモデルとは別）。null は共通ルールだけ。旧履歴には無い。 */
  rule_model?: AppliedRuleModel | null;
  rule_model_selection?: RuleModelSelection;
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
/** 直近100件より古いジョブが消えても再現できるよう、完了時の指示文は別に残す。 */
const promptStorageKey = (jobId: string) => `prediction-desk-prompt:${jobId}`;
const MAX_STORED_JOBS = 100;
const RUNNER_STALE_AFTER_MS = 30_000;
export const STALE_RUNNING_JOB_MS = 10 * 60 * 1000;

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

function generateBatchId(now: string, race: PredictionDeskRaceInput): string {
  const stamp = now.replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6);
  return `batch-${race.date_jst}-${race.race_no}r-${stamp}-${rand}`;
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const asList = (value: unknown): Row[] =>
  Array.isArray(value) ? value.filter((v): v is Row => !!v && typeof v === "object" && !Array.isArray(v)) : [];

function safeParseJsonObj(value: unknown): Row {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Row;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Row;
      }
    } catch {
      return {};
    }
  }
  return {};
}

export class PredictionDeskStore {
  private readonly trials: RuleTrialStore;

  constructor(
    private storage: PredictionDeskStorage,
    private registry: RuleModelRegistry = RULE_MODEL_REGISTRY,
  ) {
    this.trials = new RuleTrialStore(storage, registry);
  }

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
    requeuedStaleCount = 0,
  ): Promise<PredictionDeskRunnerStatus> {
    const prev = await this.storage.get<{
      requeued_stale_count?: number;
      last_requeued_at?: string | null;
    }>(STORAGE_KEY_RUNNER);
    const totalRequeued =
      (typeof prev?.requeued_stale_count === "number"
        ? prev.requeued_stale_count
        : 0) + requeuedStaleCount;
    const lastRequeuedAt =
      requeuedStaleCount > 0 ? now : (prev?.last_requeued_at ?? null);
    await this.storage.put(STORAGE_KEY_RUNNER, {
      worker_id: workerId,
      last_seen_at: now,
      requeued_stale_count: totalRequeued,
      last_requeued_at: lastRequeuedAt,
    });
    return {
      online: true,
      last_seen_at: now,
      worker_id: workerId,
      stale_after_ms: RUNNER_STALE_AFTER_MS,
      requeued_stale_count: totalRequeued,
      last_requeued_at: lastRequeuedAt,
    };
  }

  async runnerStatus(
    now = new Date().toISOString(),
  ): Promise<PredictionDeskRunnerStatus> {
    const raw = await this.storage.get<{
      worker_id?: string | null;
      last_seen_at?: string | null;
      requeued_stale_count?: number;
      last_requeued_at?: string | null;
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
      requeued_stale_count:
        typeof raw?.requeued_stale_count === "number"
          ? raw.requeued_stale_count
          : 0,
      last_requeued_at:
        typeof raw?.last_requeued_at === "string" ? raw.last_requeued_at : null,
    };
  }

  /**
   * ランナーの強制終了やPC再起動で running のまま滞留したジョブを queued に戻して自動復旧する。
   */
  async requeueStaleRunningJobs(
    now = new Date().toISOString(),
    staleAfterMs = STALE_RUNNING_JOB_MS,
  ): Promise<{ requeued_count: number; job_ids: string[] }> {
    const jobs = await this.loadJobs();
    const nowMs = Date.parse(now);
    const jobIds: string[] = [];
    for (const job of jobs) {
      if (job.status !== "running") continue;
      const refIso = job.updated_at || job.started_at || job.created_at;
      const refMs = Date.parse(refIso);
      if (!Number.isFinite(refMs) || nowMs - refMs >= staleAfterMs) {
        job.status = "queued";
        job.updated_at = now;
        job.started_at = null;
        job.worker_id = null;
        job.error = `STALE_RUNNING_REQUEUED(${refIso})`;
        jobIds.push(job.job_id);
      }
    }
    if (jobIds.length > 0) {
      await this.saveJobs(jobs);
    }
    return { requeued_count: jobIds.length, job_ids: jobIds };
  }

  async requeueJob(
    jobId: string,
    now = new Date().toISOString(),
  ): Promise<PredictionDeskJob> {
    const jobs = await this.loadJobs();
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("予想AIジョブが見つかりません", 404);
    if (job.status === "completed") {
      throw new DomainError("完了済みジョブは再投入できません", 409);
    }
    job.status = "queued";
    job.updated_at = now;
    job.started_at = null;
    job.worker_id = null;
    job.error = null;
    await this.saveJobs(jobs);
    return job;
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
    const comparison: PredictionDeskComparisonSummary = buildPredictionComparison(raceJobs);
    const batchMap = new Map<string, PredictionDeskJob[]>();
    for (const j of raceJobs) {
      if (!j.batch_id) continue;
      const list = batchMap.get(j.batch_id) ?? [];
      list.push(j);
      batchMap.set(j.batch_id, list);
    }
    const batches = [...batchMap.entries()].map(([batch_id, batchJobs]) => ({
      batch_id,
      created_at: batchJobs[batchJobs.length - 1]?.created_at ?? now,
      jobs: batchJobs,
      comparison: buildPredictionComparison(batchJobs),
    }));
    return {
      race_key: raceKey,
      messages: session.messages,
      revisions: session.revisions,
      active_job: activeJob,
      latest_job: latestJob,
      jobs: raceJobs.slice(0, 20),
      comparison,
      batches: batches.slice(0, 10),
      runner,
      real_money: false,
      auto_weight_update: false,
    };
  }

  /**
   * 既存DB/Repository から出走表・オッズ・指数/近走・馬場・当日傾向を一括取得してデータ表化する。
   * 推測で値は絶対に埋めず、欠損項目は null + 出典/取得時刻/未確認サマリーに明示する。
   */
  async fetchRaceData(
    input: Record<string, unknown>,
    options: { repo?: Repository; now?: string } = {},
  ): Promise<PredictionDeskFetchResult> {
    const repo = options.repo;
    if (!repo) {
      throw new DomainError("レースデータ取得用リポジトリが利用できません", 500);
    }
    const now = options.now ?? new Date().toISOString();
    const requestedRaceId = asText(input.race_id);
    const requestedSnapshotId = asText(input.snapshot_id);
    const requestedDate = asText(input.date_jst);
    const requestedTrack = asText(input.track);
    const requestedRaceNo = asFiniteNumber(input.race_no ?? input.race_number);

    const [
      races,
      tracks,
      courses,
      allEntries,
      horsesList,
      jockeysList,
      allOdds,
      allPerformances,
      allResults,
    ] = await Promise.all([
      repo.list("races"),
      repo.list("tracks"),
      repo.list("course_layouts"),
      repo.list("race_entries"),
      repo.list("horses"),
      repo.list("jockeys"),
      repo.list("odds_snapshots").catch(() => [] as Row[]),
      repo.list("performances").catch(() => [] as Row[]),
      repo.list("race_results").catch(() => [] as Row[]),
    ]);

    const trackById = new Map<string, Row>();
    for (const t of tracks) {
      const id = asText(t.track_id);
      if (id) trackById.set(id, t);
    }
    const courseById = new Map<string, Row>();
    for (const c of courses) {
      const id = asText(c.course_id);
      if (id) courseById.set(id, c);
    }
    const horseById = new Map<string, Row>();
    for (const h of horsesList) {
      const id = asText(h.horse_id);
      if (id) horseById.set(id, h);
    }
    const jockeyById = new Map<string, Row>();
    for (const j of jockeysList) {
      const id = asText(j.jockey_id);
      if (id) jockeyById.set(id, j);
    }

    let race: Row | undefined;
    if (requestedRaceId) {
      race = races.find((r) => asText(r.race_id) === requestedRaceId);
    }
    if (!race && requestedDate && requestedTrack && requestedRaceNo !== null) {
      race = races.find((r) => {
        if (asText(r.race_date_jst) !== requestedDate) return false;
        const rNo = asFiniteNumber(r.race_no ?? r.race_number);
        if (rNo !== requestedRaceNo) return false;
        const course = courseById.get(asText(r.course_id) ?? "");
        const track = trackById.get(asText(course?.track_id) ?? "");
        const tName = asText(track?.name ?? track?.track_name ?? r.track);
        return normalizeTrackName(tName) === normalizeTrackName(requestedTrack);
      });
    }
    if (!race) {
      throw new DomainError("対象レースがローカルDBに見つかりません", 404);
    }

    const raceId = asText(race.race_id) ?? "";
    const course = courseById.get(asText(race.course_id) ?? "");
    const track = trackById.get(asText(course?.track_id) ?? "");
    const trackName =
      asText(track?.name ?? track?.track_name ?? race.track) ??
      requestedTrack ??
      "未確認競馬場";
    const raceDateJst =
      asText(race.race_date_jst ?? race.date_jst) ??
      requestedDate ??
      now.slice(0, 10);
    const raceNoRaw = asFiniteNumber(race.race_no ?? race.race_number) ?? requestedRaceNo ?? 1;
    const raceNo =
      Number.isInteger(raceNoRaw) && raceNoRaw >= 1 && raceNoRaw <= 12 ? raceNoRaw : 1;
    const raceName = asText(race.race_name ?? race.name) ?? `${trackName}${raceNo}R`;
    const rawStart = asText(race.scheduled_start_at ?? race.scheduled_start_at_jst);
    const scheduledStartAtJst =
      rawStart && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(rawStart)
        ? rawStart
        : `${raceDateJst}T16:00:00+09:00`;

    // 1. 出走表
    const entries = allEntries
      .filter((e) => asText(e.race_id) === raceId)
      .sort((a, b) => Number(a.horse_number ?? 0) - Number(b.horse_number ?? 0));

    // 2. オッズ（最後参照用）
    const raceOdds = allOdds
      .filter((o) => asText(o.race_id) === raceId)
      .sort((a, b) => {
        const ta = Date.parse(asText(a.retrieved_at ?? a.captured_at ?? a.recorded_at) ?? "") || 0;
        const tb = Date.parse(asText(b.retrieved_at ?? b.captured_at ?? b.recorded_at) ?? "") || 0;
        return tb - ta;
      });
    const latestOddsByHorse = new Map<
      number,
      { odds: number; source: string | null; retrieved_at: string | null }
    >();
    let oddsSource: string | null = null;
    let oddsRetrievedAt: string | null = null;
    for (const o of raceOdds) {
      const hNum = asFiniteNumber(o.horse_number);
      const oddsVal = asFiniteNumber(o.win_odds ?? o.odds);
      const ticketType = asText(o.ticket_type ?? o.bet_type);
      if (ticketType && !["win", "単勝"].includes(ticketType)) continue;
      if (hNum === null || oddsVal === null || latestOddsByHorse.has(hNum)) continue;
      const src = asText(o.source ?? o.source_name);
      const retAt = asText(o.retrieved_at ?? o.captured_at ?? o.recorded_at);
      latestOddsByHorse.set(hNum, { odds: oddsVal, source: src, retrieved_at: retAt });
      if (!oddsSource && src) oddsSource = src;
      if (!oddsRetrievedAt && retAt) oddsRetrievedAt = retAt;
    }

    // 3. 指数・評価（input_snapshots / evaluation_runs 等の取得を安全に試行）
    const evalScoreByHorse = new Map<number, { score: number | null; position: string | null; source: string | null }>();
    let indexSource: string | null = null;
    let indexRetrievedAt: string | null = null;
    if (requestedSnapshotId) {
      const snap = await repo.get("race_snapshots", requestedSnapshotId).catch(() => undefined);
      if (snap) {
        indexRetrievedAt = asText(snap.created_at ?? snap.as_of ?? snap.retrieved_at);
        const contents = safeParseJsonObj(snap.contents_json ?? snap.payload_json);
        const evalRows = Array.isArray(contents.evaluations) ? (contents.evaluations as Row[]) : [];
        for (const ev of evalRows) {
          const hNum = asFiniteNumber(ev.horse_number);
          if (hNum === null) continue;
          const score = asFiniteNumber(ev.total_score ?? ev.score ?? ev.index_score);
          const pos = asText(ev.expected_position ?? ev.running_style);
          evalScoreByHorse.set(hNum, {
            score,
            position: pos,
            source: asText(ev.source) ?? "race_snapshot",
          });
          if (!indexSource) indexSource = asText(ev.source) ?? "race_snapshot";
        }
      }
    }

    // 4. 同日同場の確定レースから簡易当日傾向を集計（発走前かつ公式確定済みのみ）
    const raceStartMs = Date.parse(scheduledStartAtJst);
    const sameTrackId = asText(course?.track_id);
    const earlierRaces = races.filter((r) => {
      if (asText(r.race_id) === raceId) return false;
      if (asText(r.race_date_jst) !== raceDateJst) return false;
      const rCourse = courseById.get(asText(r.course_id) ?? "");
      if (sameTrackId && asText(rCourse?.track_id) !== sameTrackId) return false;
      const rStart = Date.parse(asText(r.scheduled_start_at) ?? "");
      return Number.isFinite(rStart) && Number.isFinite(raceStartMs) && rStart < raceStartMs;
    });
    let innerTop3 = 0;
    let totalTop3 = 0;
    let settledEarlier = 0;
    let latestTrendAt: string | null = null;
    for (const er of earlierRaces) {
      const erId = asText(er.race_id);
      const latestResult = allResults
        .filter((res) => asText(res.race_id) === erId && asText(res.official_status) === "official")
        .sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0))[0];
      if (!latestResult) continue;
      const erEntries = allEntries.filter((e) => asText(e.race_id) === erId);
      const draws = erEntries.map((e) => asFiniteNumber(e.draw_number)).filter((d): d is number => d !== null && d > 0);
      if (draws.length === 0) continue;
      const half = Math.max(...draws) / 2;
      const finishOrder = Array.isArray(latestResult.finish_order_json)
        ? (latestResult.finish_order_json as unknown[]).flat().slice(0, 3)
        : [];
      if (finishOrder.length === 0) continue;
      settledEarlier += 1;
      const pubAt = asText(latestResult.published_at ?? latestResult.created_at);
      if (pubAt && (!latestTrendAt || Date.parse(pubAt) > Date.parse(latestTrendAt))) {
        latestTrendAt = pubAt;
      }
      for (const hNumRaw of finishOrder) {
        const hNum = Number(hNumRaw);
        const ent = erEntries.find((e) => Number(e.horse_number) === hNum);
        const d = asFiniteNumber(ent?.draw_number);
        if (d === null || d <= 0) continue;
        totalTop3 += 1;
        if (d <= half) innerTop3 += 1;
      }
    }
    const trends =
      asText(race.trends ?? race.track_bias) ??
      (settledEarlier > 0 && totalTop3 > 0
        ? `同日同場確定${settledEarlier}R集計: 内枠好走率 ${innerTop3}/${totalTop3}（${Math.round((innerTop3 / totalTop3) * 100)}%）`
        : null);
    const trendsSource = asText(race.trends ?? race.track_bias)
      ? asText(race.source ?? race.source_name)
      : settledEarlier > 0
        ? "local_db_same_day_results"
        : null;

    const raceSource = asText(race.source ?? race.source_name);
    const raceSourceUrl = asText(race.source_url);
    const raceRetrievedAt = asText(race.retrieved_at ?? race.captured_at ?? race.updated_at);
    // 馬場・天候は発走前に取得したスナップショットにある。新しい順に、値のあるものを使う。
    const observed = (await repo.list("race_snapshots").catch(() => [] as Row[]))
      .filter((s) => {
        const at = Date.parse(asText(s.captured_at) ?? "");
        return asText(s.race_id) === raceId && at <= Date.parse(now) && !(at > raceStartMs);
      })
      .sort((a, b) => Date.parse(String(b.captured_at)) - Date.parse(String(a.captured_at)));
    const goingSnapshot = observed.find((s) => asText(s.going));
    const goingInRace = asText(race.going ?? race.track_condition);
    const going = goingInRace ?? asText(goingSnapshot?.going);
    const weather = asText(race.weather) ?? asText(observed.find((s) => asText(s.weather))?.weather);

    const raceDistance = asFiniteNumber(course?.distance_m ?? race.distance_m);
    const researchSnapshot = observed.find((s) => safeParseJsonObj(s.evidence_json).research);
    const researched = safeParseJsonObj(safeParseJsonObj(researchSnapshot?.evidence_json).research).horses;
    const runsByEntry = entries.map((e) => collectPastRuns(
      raceDateJst,
      asList(asList(researched).find((h) => Number(h.horse_number) === Number(e.horse_number))?.recent_runs),
      allPerformances.filter((p) => asText(p.horse_id) !== null && asText(p.horse_id) === asText(e.horse_id)),
    ));
    // 指数は全頭で同じ計算のものだけを使う。種類の違う点数を混ぜない。
    const given = entries.map((e) => asFiniteNumber(e.index_score ?? e.index) ?? evalScoreByHorse.get(Number(e.horse_number))?.score ?? null);
    const conditions = conditionScores(runsByEntry, { date: raceDateJst, distance_m: raceDistance });
    const computed = supportsIndex(trackName) && !given.some((v) => v !== null) && entries.length > 0 && conditions.known / entries.length >= FORM_MIN_KNOWN ? conditions : null;
    if (computed) {
      indexSource = PAST_FORM_VERSION;
      indexRetrievedAt = asText(researchSnapshot?.captured_at);
    }

    const horses: PredictionDeskHorseInput[] = entries.map((e, idx) => {
      const horseNumber = Number(e.horse_number ?? idx + 1);
      const horseId = asText(e.horse_id);
      const horseMaster = horseId ? horseById.get(horseId) : undefined;
      const jockeyId = asText(e.jockey_id);
      const jockeyMaster = jockeyId ? jockeyById.get(jockeyId) : undefined;

      const horseName =
        asText(e.horse_name ?? horseMaster?.horse_name) ?? `馬${horseNumber}`;
      const jockey =
        asText(e.jockey_name ?? jockeyMaster?.jockey_name) ?? null;
      const drawNumber = asFiniteNumber(e.draw_number ?? e.gate_number ?? e.post_position);
      const weightKg = asFiniteNumber(e.weight_kg ?? e.carried_weight_kg);

      // 発走前の調査で読んだ近走と、保存済みの成績を合わせる。当日以降の成績は渡さない。
      const runs = runsByEntry[idx]!;
      const form = pastFormFields(runs, { track: trackName, distance_m: raceDistance, going });
      const recentRuns = asText(e.recent_runs) ?? form.recent_runs;

      const evInfo = evalScoreByHorse.get(horseNumber);
      const indexScore =
        computed ? (computed.scores[idx]!.known ? computed.scores[idx]!.score : null) : given[idx]!;
      const runningStyle =
        asText(e.running_style) ?? evInfo?.position ?? form.running_style;
      const aptitude = asText(e.aptitude) ?? form.aptitude;
      const experienceNote = asText(e.experience_note);
      const distanceRecord = asText(e.distance_record) ?? form.distance_record;

      const oddsInfo = latestOddsByHorse.get(horseNumber);
      const odds = asFiniteNumber(e.odds ?? e.win_odds) ?? oddsInfo?.odds ?? null;

      const unconfirmedFields: string[] = [];
      if (odds === null) unconfirmedFields.push("odds");
      if (indexScore === null) unconfirmedFields.push("index_score");
      if (!recentRuns) unconfirmedFields.push("recent_runs");
      if (!aptitude) unconfirmedFields.push("aptitude");
      if (!runningStyle) unconfirmedFields.push("running_style");

      return {
        horse_number: horseNumber,
        horse_name: horseName,
        jockey,
        draw_number: drawNumber,
        weight_kg: weightKg,
        odds,
        index_score: indexScore,
        recent_runs: recentRuns,
        aptitude,
        running_style: runningStyle,
        experience_note: experienceNote,
        distance_record: distanceRecord,
        distance_risk: form.distance_risk,
        source: asText(e.source) ?? oddsInfo?.source ?? raceSource,
        retrieved_at: oddsInfo?.retrieved_at ?? asText(e.retrieved_at) ?? raceRetrievedAt,
        unconfirmed_fields: unconfirmedFields,
      };
    });

    const raceInput = normalizeRaceInput({
      date_jst: raceDateJst,
      track: trackName,
      race_no: raceNo,
      race_name: raceName,
      scheduled_start_at_jst: scheduledStartAtJst,
      surface: asText(course?.surface ?? race.surface),
      distance_m: asFiniteNumber(course?.distance_m ?? race.distance_m),
      race_class: asText(race.race_class ?? race.grade),
      is_final_race:
        race.is_final_race === true || /ファイナル|最終/.test(raceName),
      going,
      weather,
      trends,
      pace_note: asText(race.pace_note),
      source: raceSource ?? oddsSource ?? trendsSource,
      source_url: raceSourceUrl,
      retrieved_at: raceRetrievedAt ?? oddsRetrievedAt ?? latestTrendAt,
      unconfirmed_notes: computed ? [INDEX_NOTE] : [],
      horses,
    });

    const checklist = evaluatePredictionChecklist(raceInput);
    const total = raceInput.horses.length;
    const oddsCount = raceInput.horses.filter((h) => h.odds !== null).length;
    const indexCount = raceInput.horses.filter((h) => h.index_score !== null).length;
    const recentCount = raceInput.horses.filter((h) => h.recent_runs !== null).length;

    const sources: PredictionDeskSourceSummary[] = [
      {
        key: "entries",
        label: "出走表",
        status: total > 0 ? "ok" : "missing",
        source: raceSource,
        retrieved_at: raceRetrievedAt,
        detail: `${total}頭取得`,
      },
      {
        key: "odds",
        label: "オッズ（最後参照）",
        status:
          total > 0 && oddsCount === total
            ? "ok"
            : oddsCount > 0
              ? "partial"
              : "missing",
        source: oddsSource,
        retrieved_at: oddsRetrievedAt,
        detail: `${oddsCount}/${total}頭取得`,
      },
      {
        key: "index",
        label: "指数・近走",
        status:
          total > 0 && indexCount === total && recentCount === total
            ? "ok"
            : indexCount > 0 || recentCount > 0
              ? "partial"
              : "missing",
        source: indexSource ?? (recentCount > 0 ? "local_db_performances" : null),
        retrieved_at: indexRetrievedAt,
        detail: `指数 ${indexCount}/${total}頭・近走 ${recentCount}/${total}頭`,
      },
      {
        key: "going",
        label: "馬場・天候",
        status: going && weather ? "ok" : going || weather ? "partial" : "missing",
        source: goingInRace || !goingSnapshot ? raceSource : asText(goingSnapshot.source),
        retrieved_at: goingInRace || !goingSnapshot ? raceRetrievedAt : asText(goingSnapshot.captured_at),
        detail: `馬場: ${going ?? "未確認"} / 天候: ${weather ?? "未確認"}`,
      },
      {
        key: "trends",
        label: "当日傾向",
        status: trends ? "ok" : "missing",
        source: trendsSource,
        retrieved_at: latestTrendAt ?? raceRetrievedAt,
        detail: trends ? trends : "未確認（確定レース集計なし）",
      },
    ];

    const unconfirmedSummary = sources
      .filter((s) => s.status !== "ok")
      .map((s) => `${s.label}: ${s.detail}`);

    return {
      race_input: raceInput,
      checklist,
      fetched_at: now,
      sources,
      unconfirmed_summary: unconfirmedSummary,
      race_id: raceId || null,
      snapshot_id: requestedSnapshotId,
      real_money: false,
      auto_weight_update: false,
    };
  }

  /**
   * 同一レースを複数モデルで同時投入し、比較用バッチとしてキューに積む。
   */
  async createBatchJobs(
    input: Record<string, unknown>,
    now = new Date().toISOString(),
  ): Promise<{
    batch_id: string;
    race_key: string;
    models: string[];
    jobs: PredictionDeskJob[];
  }> {
    const raceInput = normalizeRaceInput(input.race_input ?? input.race ?? input);
    const rawModels = Array.isArray(input.models) ? input.models : [];
    const models = Array.from(
      new Set(
        rawModels
          .filter((m): m is string => typeof m === "string")
          .map((m) => m.trim())
          .filter((m) => m.length > 0),
      ),
    );
    const selectedModels =
      models.length > 0 ? models.slice(0, 5) : [...DEFAULT_PREDICTION_DESK_MODELS];
    if (selectedModels.length === 0) {
      throw new DomainError("実行するモデルを1件以上指定してください", 400);
    }

    const batchId = generateBatchId(now, raceInput);
    const producerBase =
      typeof input.producer === "string" && input.producer.trim()
        ? input.producer.trim()
        : "prediction-desk";
    const registerManual = input.register_manual_record === true;

    const createdJobs: PredictionDeskJob[] = [];
    for (const model of selectedModels) {
      const job = await this.createJob(
        {
          race_input: raceInput,
          model,
          batch_id: batchId,
          producer: producerBase,
          register_manual_record: registerManual,
          rules_markdown: input.rules_markdown,
          system_prompt_markdown: input.system_prompt_markdown,
        },
        now,
      );
      createdJobs.push(job);
    }

    return {
      batch_id: batchId,
      race_key: predictionDeskRaceKey(raceInput),
      models: selectedModels,
      jobs: createdJobs,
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
      rule_model_selection: selectRuleModels(raceInput, this.registry),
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
    const selection = selectRuleModels(raceInput, this.registry);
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
      batch_id:
        typeof input.batch_id === "string" && input.batch_id.trim()
          ? input.batch_id.trim()
          : null,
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
      rule_model: selection.adopted,
      rule_model_selection: selection,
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

    // 改訂は、もとの予想と同じルールモデルで続ける。初回だけレース条件から選ぶ。
    const ruleModel = latestRevision
      ? (latestRevision.rule_model ?? null)
      : selectRuleModels(raceInput, this.registry).adopted;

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
      rule_model: ruleModel,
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
    staleAfterMs = STALE_RUNNING_JOB_MS,
  ): Promise<PredictionDeskJob | null> {
    const recovered = await this.requeueStaleRunningJobs(now, staleAfterMs);
    await this.recordHeartbeat(workerId, now, recovered.requeued_count);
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
        rule_model: job.rule_model ?? null,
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
        rule_model: job.rule_model ?? null,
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
    if (job.prompt) {
      await this.storage.put(promptStorageKey(job.job_id), {
        job_id: job.job_id,
        race_key: raceKey,
        revision_version: revisionVersion,
        rule_model: job.rule_model ?? null,
        selected_model: selectedModel,
        prompt: job.prompt,
        completed_at: now,
      });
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
    const trialContext = { repo: context.repo, now };

    if (/^\/api\/prediction-desk\/rule-(?:models|trials)(?:\/|$)/.test(pathname)) {
      const handled = await this.trials.route(request, () => readJsonBody(request), trialContext);
      if (handled) return handled;
    }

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
      // 処理中の生存通知では、いま動いているジョブを中断扱いにしない。
      const recovered = input.busy === true
        ? { requeued_count: 0, job_ids: [] }
        : await this.requeueStaleRunningJobs(now);
      return jsonResponse({
        runner: await this.recordHeartbeat(workerId, now, recovered.requeued_count),
        requeued_stale_count: recovered.requeued_count,
        requeued_job_ids: recovered.job_ids,
      });
    }

    if (pathname === "/api/prediction-desk/fetch-race-data" && method === "POST") {
      const input = await readJsonBody(request);
      const fetched = await this.fetchRaceData(input, {
        repo: context.repo,
        now,
      });
      return jsonResponse(fetched);
    }

    if (pathname === "/api/prediction-desk/batch" && method === "POST") {
      const input = await readJsonBody(request);
      const batch = await this.createBatchJobs(input, now);
      return jsonResponse(
        { ...batch, rule_trial: await this.trials.tryEnroll(input.race_input ?? input.race ?? input, trialContext) },
        201,
      );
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
      return jsonResponse(
        { ...job, rule_trial: await this.trials.tryEnroll(job.race_input, trialContext) },
        201,
      );
    }

    if (pathname === "/api/prediction-desk/jobs/claim" && method === "POST") {
      const input = await readJsonBody(request);
      const workerId =
        typeof input.worker_id === "string" && input.worker_id.trim()
          ? input.worker_id.trim()
          : "local-worker";
      const job = await this.claimNext(workerId, now);
      // 比較予想は通常予想が無いときだけ、対応しているランナーにだけ渡す。
      const canRunTrial = Array.isArray(input.capabilities) && input.capabilities.includes("rule_trial");
      return jsonResponse({ job: job ?? (canRunTrial ? await this.trials.claimNext(now) : null) });
    }

    const promptMatch = pathname.match(/^\/api\/prediction-desk\/jobs\/([^/]+)\/prompt$/);
    if (promptMatch && method === "GET") {
      const saved = await this.storage.get(promptStorageKey(decodeURIComponent(promptMatch[1])));
      if (!saved) throw new DomainError("保存済みの指示文が見つかりません", 404);
      return jsonResponse(saved);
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

    const requeueMatch = pathname.match(
      /^\/api\/prediction-desk\/jobs\/([^/]+)\/requeue$/,
    );
    if (requeueMatch && method === "POST") {
      const job = await this.requeueJob(decodeURIComponent(requeueMatch[1]), now);
      return jsonResponse(job);
    }

    return jsonResponse({ error: "予想AI窓口のルートが見つかりません" }, 404);
  }
}
