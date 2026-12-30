// レース窓口の受付、ジョブ、1レース分の資料。AIの呼出しはPC側のランナーが行う。
import { DomainError, jstDate, obj, requireCondition, rows, str, type Json, type Row } from "../../../packages/shared/src/domain";
import { normalizeTrackName } from "../../../packages/shared/src/course-catalog";
import { raceLabel } from "../../../packages/shared/src/front-desk";
import {
  describeRun, mergeRuns, parseSources, RACE_DESK_FILL_TEXT, RACE_DESK_MAX_TEXT, RACE_DESK_MAX_WEB_PER_DAY, RACE_DESK_REVISE_TEXT,
  type RaceDeskFacts, type RaceDeskMessage, type RaceDeskRevision, type RaceDeskStage, type RaceDeskView,
} from "../../../packages/shared/src/race-desk";
import { get, type Repository } from "../../../packages/shared/src/repository";
import type { PredictionDeskJob, PredictionDeskSession, PredictionDeskStorage, PredictionDeskStore } from "./prediction-desk";
import { asPackRun } from "./run-records";

const JOBS_KEY = "race-desk-jobs";
const messagesKey = (raceId: string) => `race-desk:${raceId}`;
const MAX_JOBS = 200;
const MAX_MESSAGES = 100;
const STALE_MS = 60 * 60_000;
const MAX_ATTEMPTS = 2;

export interface RaceDeskJob {
  job_id: string;
  race_id: string;
  label: string;
  /** fill は本人がボタンで頼んだ補完。ask はAIが発言を読んで作業を決める。 */
  kind: "ask" | "fill";
  stage: RaceDeskStage;
  status: "queued" | "running" | "completed" | "failed";
  date: string;
  question: string;
  message_id: string;
  used_web: boolean;
  attempts: number;
  worker_id: string | null;
  model: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}
export interface RaceDeskContext {
  repo: Repository;
  now: string;
  desk: PredictionDeskStore;
  runner?: { online: boolean; last_seen_at: string | null };
}

const isActive = (j: { status: string }) => j.status === "queued" || j.status === "running";
const newest = (list: Row[], key: string) => [...list].sort((a, b) => String(b[key]).localeCompare(String(a[key])))[0];

async function identify(repo: Repository, raceId: string) {
  const race = await get(repo, "races", raceId);
  const course = await repo.get("course_layouts", str(race, "course_id"));
  const track = course ? await repo.get("tracks", str(course, "track_id")) : undefined;
  const target = { track: normalizeTrackName(track?.name) || "不明", race_no: Number(race.race_number) };
  return { race, course, ...target, label: raceLabel(target), day: str(race, "race_date_jst") };
}
const hasStarted = (race: Row, now: string) =>
  race.status !== "scheduled" || Date.parse(str(race, "scheduled_start_at")) <= Date.parse(now);

/** 1レース分の資料。過去走のオッズ・人気と本人のBetは入れない。読み取りだけ。 */
export async function raceDeskFacts(repo: Repository, raceId: string, now: string, session?: PredictionDeskSession): Promise<RaceDeskFacts> {
  const { race, course, track, race_no, day } = await identify(repo, raceId);
  const [allEntries, horses, jockeys, performances, snapshots, predictions, adoptions, evaluations, results] = await Promise.all([
    repo.list("race_entries"), repo.list("horses"), repo.list("jockeys"), repo.list("performances"), repo.list("race_snapshots"),
    repo.list("predictions"), repo.list("prediction_adoptions"), repo.list("horse_evaluations"), repo.list("race_results"),
  ]);
  const entries = allEntries.filter((e) => e.race_id === raceId).sort((a, b) => Number(a.horse_number) - Number(b.horse_number));
  const ids = new Set(entries.map((e) => e.horse_id));
  const horseName = new Map(horses.filter((h) => ids.has(h.horse_id)).map((h) => [h.horse_id, h.horse_name]));
  const jockeyName = new Map(jockeys.map((j) => [j.jockey_id, j.jockey_name]));
  const saved = performances.filter((p) => ids.has(p.horse_id) && typeof p.run_date_jst === "string")
    .sort((a, b) => String(b.run_date_jst).localeCompare(String(a.run_date_jst)));
  const own = snapshots.filter((s) => s.race_id === raceId).sort((a, b) => String(b.captured_at).localeCompare(String(a.captured_at)));
  const researchOf = (s: Row) => obj(obj(s.evidence_json ?? {}).research ?? {});
  const snapshot = own.find((s) => Array.isArray(researchOf(s).horses));
  const research = snapshot ? researchOf(snapshot) : {};

  const adoptedId = adoptions.find((a) => a.race_id === raceId)?.prediction_id;
  const prediction = predictions.find((p) => p.prediction_id === adoptedId)
    ?? newest(predictions.filter((p) => p.race_id === raceId && p.status === "locked"), "predicted_at");
  const numberOf = new Map(entries.map((e) => [e.entry_id, e.horse_number]));
  const revision = session?.revisions.at(-1);
  const official = newest(results.filter((r) => r.race_id === raceId && r.official_status === "official"), "revision");

  return {
    race: {
      track, race_no, name: race.name ?? null, date: day, start_at: race.scheduled_start_at!, started: hasStarted(race, now),
      surface: course?.surface ?? null, distance_m: course?.distance_m ?? null, direction: course?.direction ?? null,
      straight_length_m: course?.straight_length_m ?? null,
      going: own.find((s) => s.going)?.going ?? null, weather: own.find((s) => s.weather)?.weather ?? null,
      track_notes: (research.track_notes ?? []) as Json,
      card_read_from: research.read_from ?? null,
    },
    horses: entries.map((e) => {
      const seen = rows(research.horses ?? []).find((h) => h.horse_number === e.horse_number);
      const runs = mergeRuns(saved.filter((p) => p.horse_id === e.horse_id).map(asPackRun), rows(seen?.recent_runs ?? []), day);
      const change = Number(course?.distance_m) - Number(runs[0]?.distance_m);
      return {
        horse_number: e.horse_number!, horse_name: horseName.get(e.horse_id ?? null) ?? null, jockey: jockeyName.get(e.jockey_id ?? null) ?? null,
        draw_number: e.draw_number ?? null, carried_weight_kg: e.carried_weight_kg ?? null, status: e.status ?? null,
        change_from_last_m: Number.isFinite(change) ? change : null, runs,
        jockey_notes: rows(seen?.jockey_notes ?? []).map((j) => (j.note ?? null) as Json),
      };
    }),
    prediction: prediction ? {
      kind: prediction.kind ?? null, predicted_at: prediction.predicted_at ?? null,
      rationale: typeof prediction.rationale === "string" ? prediction.rationale.slice(0, 1200) : null,
      ranking: evaluations.filter((v) => v.prediction_id === prediction.prediction_id).sort((a, b) => Number(a.rank) - Number(b.rank))
        .map((v) => {
          const why = obj(v.evidence_json ?? {}).rationale;
          return { rank: v.rank ?? null, horse_number: numberOf.get(v.entry_id ?? null) ?? null, score: v.score ?? null, why: typeof why === "string" ? why.slice(0, 200) : null };
        }),
    } : null,
    revision: revision ? {
      version: revision.version, axis: revision.output.axis, partners: revision.output.partners, longshots: revision.output.longshots,
      bets: revision.output.bets, rationale: revision.output.rationale,
    } as unknown as Row : null,
    result: official?.finish_order_json ?? null,
    snapshot_id: typeof snapshot?.snapshot_id === "string" ? snapshot.snapshot_id : null,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

export class RaceDeskStore {
  constructor(private storage: PredictionDeskStorage) {}

  private jobs = async () => (await this.storage.get<RaceDeskJob[]>(JOBS_KEY)) ?? [];
  private saveJobs(jobs: RaceDeskJob[]) {
    // 進行中のジョブは件数の上限で消さない。
    const kept = new Set([...jobs.filter(isActive), ...jobs.filter((j) => !isActive(j)).slice(-MAX_JOBS)]);
    return this.storage.put(JOBS_KEY, jobs.filter((j) => kept.has(j)));
  }
  private messages = async (raceId: string) => (await this.storage.get<RaceDeskMessage[]>(messagesKey(raceId))) ?? [];
  private async say(raceId: string, role: RaceDeskMessage["role"], text: string, now: string, extra: Partial<RaceDeskMessage> = {}) {
    const message: RaceDeskMessage = { id: crypto.randomUUID(), role, text, created_at: now, ...extra };
    await this.storage.put(messagesKey(raceId), [...(await this.messages(raceId)), message].slice(-MAX_MESSAGES));
    return message;
  }
  private webUsed = (jobs: RaceDeskJob[], date: string) => jobs.filter((j) => j.date === date && j.used_web).length;

  /** 作り直しは予想AI窓口の仕組みに渡す。版・ルールモデル・指示文の保存はそちらが受け持つ。 */
  private async requestRevision(raceId: string, message: string, context: RaceDeskContext) {
    const { repo, now, desk } = context;
    const { race_input: input } = await desk.fetchRaceData({ race_id: raceId }, { repo, now });
    const facts = await raceDeskFacts(repo, raceId, now);
    const active = new Set(facts.horses.filter((h) => h.status === "active").map((h) => h.horse_number));
    const horses = input.horses.filter((h) => active.has(h.horse_number)).map((h) => {
      const runs = rows(facts.horses.find((x) => x.horse_number === h.horse_number)?.runs ?? []);
      // 日付入りの近走が既にあればそのまま使う。無ければ、出馬表の調査分も合わせた近走を渡す。
      return /\d{4}-\d{2}-\d{2}/u.test(h.recent_runs ?? "") || !runs.length
        ? h : { ...h, recent_runs: runs.map(describeRun).join(" / ") };
    });
    const { job } = await desk.createChatJob({
      race_input: { ...input, horses }, message, producer: "race-desk", register_manual_record: false,
    }, now);
    return { prediction_job_id: job.job_id, prediction_race_key: job.race_key };
  }

  private async view(raceId: string, context: RaceDeskContext): Promise<RaceDeskView> {
    const { race, label } = await identify(context.repo, raceId);
    const [jobs, saved] = await Promise.all([this.jobs(), this.messages(raceId)]);
    const active = jobs.find((j) => j.race_id === raceId && isActive(j));
    const messages = await this.withRevisions(saved, context.desk);
    return {
      race_id: raceId, label, started: hasStarted(race, context.now), messages,
      active: active ? { status: active.status as "queued" | "running", stage: active.stage } : null,
      web_used: this.webUsed(jobs, jstDate(context.now)), web_limit: RACE_DESK_MAX_WEB_PER_DAY,
      runner: {
        // 長いAI呼出し中は生存通知が止まるため、実行中のジョブがあれば稼働中とみなす。
        online: Boolean(context.runner?.online) || jobs.some((j) => j.status === "running") || messages.some((m) => m.revision?.status === "running"),
        last_seen_at: context.runner?.last_seen_at ?? null,
      },
    };
  }

  private async withRevisions(messages: RaceDeskMessage[], desk: PredictionDeskStore): Promise<RaceDeskMessage[]> {
    const key = messages.find((m) => m.prediction_race_key)?.prediction_race_key;
    if (!key) return messages;
    const session = (await desk.getSession(key)) as unknown as PredictionDeskSession;
    const jobs: PredictionDeskJob[] = await desk.listJobs();
    return messages.map((m) => {
      if (!m.prediction_job_id) return m;
      const job = jobs.find((j) => j.job_id === m.prediction_job_id);
      const made = session.revisions.find((r) => r.job_id === m.prediction_job_id);
      const answer = session.messages.find((x) => x.role === "assistant" && x.job_id === m.prediction_job_id);
      const revision: RaceDeskRevision = {
        status: made || answer ? "completed" : job?.status ?? "failed", race_key: key,
        version: made?.version ?? null, reply: made?.reply ?? answer?.content ?? null, error: job?.error ?? null,
        axis: made?.output.axis ?? [], partners: made?.output.partners ?? [], longshots: made?.output.longshots ?? [],
        bets: made?.output.bets ?? [], missing: made?.output.missing_data ?? [], adopted: Boolean(made?.manual_record_result),
      };
      return { ...m, model: made?.selected_model ?? answer?.model ?? m.model, revision };
    });
  }

  private async receive(raceId: string, input: Row, context: RaceDeskContext) {
    const { now } = context;
    const text = typeof input.text === "string" ? input.text.trim() : "";
    requireCondition(text.length > 0 && text.length <= RACE_DESK_MAX_TEXT, `メッセージは1〜${RACE_DESK_MAX_TEXT}文字です`);
    const { race, label } = await identify(context.repo, raceId);
    const current = await this.view(raceId, context);
    requireCondition(!current.active && !current.messages.some((m) => m.revision && isActive(m.revision)),
      "前の依頼を処理中です。終わってから送ってください", 409);
    const message = await this.say(raceId, "user", text, now);
    const fill = text === RACE_DESK_FILL_TEXT, revise = text === RACE_DESK_REVISE_TEXT;
    if ((fill || revise) && hasStarted(race, now)) {
      await this.say(raceId, "assistant", "発走後のため、情報の補完と予想の作り直しはできません。質問には答えられます。", now);
      return;
    }
    const jobs = await this.jobs();
    if (fill && this.webUsed(jobs, jstDate(now)) >= RACE_DESK_MAX_WEB_PER_DAY) {
      await this.say(raceId, "assistant", `ネットを使う処理は1日${RACE_DESK_MAX_WEB_PER_DAY}回までで、本日の上限に達しました。`, now);
      return;
    }
    if (revise) {
      await this.say(raceId, "assistant", "予想を作り直します。", now, await this.requestRevision(raceId, text, context));
      return;
    }
    jobs.push({
      job_id: `race-${jstDate(now)}-${crypto.randomUUID()}`, race_id: raceId, label, kind: fill ? "fill" : "ask", stage: fill ? "fill" : "ask",
      status: "queued", date: jstDate(now), question: text, message_id: message.id, used_web: false, attempts: 0, worker_id: null,
      model: null, error: null, created_at: now, updated_at: now,
    });
    await this.saveJobs(jobs);
  }

  private async claim(input: Row, now: string) {
    const worker = str(input, "worker_id");
    const jobs = await this.jobs();
    for (const job of jobs.filter((j) => j.status === "running")) {
      // ランナーは1つずつ処理する。同じランナーが次を取りに来たら、残っている実行中は中断されたもの。
      if (job.worker_id !== worker && Date.parse(now) - Date.parse(job.updated_at) < STALE_MS) continue;
      if (job.attempts >= MAX_ATTEMPTS) await this.finishFailed(job, "処理が途中で止まりました", now);
      else Object.assign(job, { status: "queued", updated_at: now });
    }
    const job = jobs.find((j) => j.status === "queued");
    const webLeft = Math.max(0, RACE_DESK_MAX_WEB_PER_DAY - this.webUsed(jobs.filter((j) => j !== job), jstDate(now)));
    if (job) Object.assign(job, { status: "running", attempts: job.attempts + 1, worker_id: worker, updated_at: now });
    await this.saveJobs(jobs);
    if (!job) return { job: null };
    const messages = await this.messages(job.race_id);
    const index = messages.findIndex((m) => m.id === job.message_id);
    return { job, history: messages.slice(0, index < 0 ? undefined : index).slice(-10), web_left: webLeft };
  }

  private async finishFailed(job: RaceDeskJob, error: string, now: string) {
    Object.assign(job, { status: "failed", error, updated_at: now });
    await this.say(job.race_id, "assistant", `${job.stage === "fill" ? "情報を補えませんでした" : "回答を作れませんでした"}。${error}。`, now, { tone: "error" });
  }

  private async update(jobId: string, outcome: string, input: Row, context: RaceDeskContext) {
    const { now } = context;
    const jobs = await this.jobs();
    const job = jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("レース窓口のジョブが見つかりません", 404);
    // 返事だけが届かずに送り直された完了は、そのまま受け取る。
    if (outcome === "complete" && job.status === "completed") return { job };
    requireCondition(job.status === "running", "このジョブは実行中ではありません", 409);
    if (outcome === "stage") {
      requireCondition(input.stage === "research" || input.stage === "fill", "段階が不正です");
      // 成功しなくてもAIの利用枠は使うため、始めた時点で数える。
      Object.assign(job, { stage: input.stage, used_web: true, updated_at: now });
    } else if (outcome === "fail") {
      await this.finishFailed(job, typeof input.error === "string" ? input.error.slice(0, 300) : "原因を確認できませんでした", now);
    } else {
      const text = str(input, "reply").slice(0, 3000);
      let revision: Partial<RaceDeskMessage> = {};
      let note = "";
      if (typeof input.revise === "string" && input.revise.trim()) {
        const { race } = await identify(context.repo, job.race_id);
        if (hasStarted(race, now)) note = "\n発走したため、予想の作り直しは行いませんでした。";
        else {
          const instruction = input.revise.trim();
          revision = await this.requestRevision(job.race_id,
            instruction === job.question ? instruction : `${job.question}\n（会話を踏まえた指示: ${instruction.slice(0, 2500)}）`, context);
        }
      }
      Object.assign(job, { status: "completed", model: typeof input.model === "string" ? input.model : null, updated_at: now });
      await this.say(job.race_id, "assistant", text + note, now, {
        model: job.model, sources: parseSources(input.sources), data_changed: input.data_changed === true, ...revision,
      });
    }
    await this.saveJobs(jobs);
    return { job };
  }

  async route(request: Request, context: RaceDeskContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/race-desk/, "");
    if (request.method === "GET" && path === "/facts") {
      const raceId = url.searchParams.get("race_id") ?? "";
      const { day, track, race_no } = await identify(context.repo, raceId);
      const session = await context.desk.getSession(`${day}|${track}|${race_no}`);
      return json({ facts: await raceDeskFacts(context.repo, raceId, context.now, session as unknown as PredictionDeskSession) });
    }
    const race = path.match(/^\/races\/([^/]+)$/);
    if (request.method === "GET" && race) return json(await this.view(decodeURIComponent(race[1]!), context));
    requireCondition(request.method === "POST", "レース窓口のルートが見つかりません", 404);
    const text = await request.text();
    requireCondition(text.length <= 64 * 1024, "送信内容が大きすぎます", 413);
    let input: Row;
    try { input = obj(JSON.parse(text)); } catch { throw new DomainError("JSONの形式が不正です", 400); }
    if (race) {
      const raceId = decodeURIComponent(race[1]!);
      await this.receive(raceId, input, context);
      return json(await this.view(raceId, context), 201);
    }
    if (path === "/jobs/claim") return json(await this.claim(input, context.now));
    const match = path.match(/^\/jobs\/([^/]+)\/(stage|complete|fail)$/);
    if (match) return json(await this.update(decodeURIComponent(match[1]!), match[2]!, input, context));
    throw new DomainError("レース窓口のルートが見つかりません", 404);
  }
}
