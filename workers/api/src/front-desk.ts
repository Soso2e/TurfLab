// 総合窓口の受付、ジョブ、本日のレース一覧の計算。AIの呼出しはPC側のランナーが行う。
import { collectPastRuns, conditionScores, FORM_MIN_KNOWN } from "../../../packages/shared/src/past-form";
import { DomainError, jstDate, obj, requireCondition, str, type Row } from "../../../packages/shared/src/domain";
import { normalizeTrackName } from "../../../packages/shared/src/course-catalog";
import type { Repository } from "../../../packages/shared/src/repository";
import {
  boardSummary, describeRace, parseFrontDeskAnswer, parseFrontDeskIntent, raceLabel, raceMetrics, rankRaces, SEARCH_SUMMARY_NOTE, sortScores,
  FRONT_DESK_MAX_FETCH_PER_DAY, FRONT_DESK_MAX_FETCH_PER_MESSAGE, FRONT_DESK_MAX_TEXT, FRONT_DESK_MODEL, FRONT_DESK_TRACKS,
  type BoardRace, type DrawBias, type FrontDeskBoard, type FrontDeskMessage, type HorseScore, type RaceTarget, type ScoreBasis,
} from "../../../packages/shared/src/front-desk";
import type { PredictionDeskStorage } from "./prediction-desk";

const KEY = "front-desk";
const MAX_JOBS = 100;
const MAX_MESSAGES = 200;
const STALE_MS = 60 * 60_000;
const MAX_ATTEMPTS = 2;

export interface FrontDeskJob {
  job_id: string;
  kind: "fetch" | "ask";
  status: "queued" | "running" | "completed" | "failed";
  date: string;
  target: RaceTarget | null;
  question: string | null;
  attempts: number;
  worker_id: string | null;
  race_id: string | null;
  model: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
}
interface State {
  messages: FrontDeskMessage[];
  jobs: FrontDeskJob[];
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const listOf = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object" && !Array.isArray(x)) as Row[] : []);
const newest = (list: Row[], key: string) => [...list].sort((a, b) => String(b[key]).localeCompare(String(a[key])))[0];

/** 本日の取得済みレースの点数・自信度・偏り。読み取りだけで、予想や重みは変えない。 */
export async function frontDeskBoard(repo: Repository, options: {
  date: string; now: string; provisional?: Row[]; requested?: Set<string>;
}): Promise<FrontDeskBoard> {
  const { date, now } = options;
  const [allRaces, courses, tracks, entries, horses, predictions, evaluations, snapshots, performances, results] = await Promise.all([
    repo.list("races"), repo.list("course_layouts"), repo.list("tracks"), repo.list("race_entries"), repo.list("horses"),
    repo.list("predictions"), repo.list("horse_evaluations"), repo.list("race_snapshots"), repo.list("performances"), repo.list("race_results"),
  ]);
  const courseById = new Map<unknown, Row>(courses.map((c) => [c.course_id, c]));
  const courseTrack = new Map(courses.map((c) => [c.course_id, c.track_id]));
  const trackName = new Map(tracks.map((t) => [t.track_id, normalizeTrackName(t.name)]));
  const horseName = new Map(horses.map((h) => [h.horse_id, String(h.horse_name ?? "")]));
  const today = allRaces.filter((r) => r.race_date_jst === date)
    .sort((a, b) => String(a.scheduled_start_at).localeCompare(String(b.scheduled_start_at)));
  const runsByHorse = new Map<unknown, Row[]>();
  for (const p of performances) runsByHorse.set(p.horse_id, [...(runsByHorse.get(p.horse_id) ?? []), p]);

  const races: BoardRace[] = today.map((race) => {
    const raceId = str(race, "race_id");
    const field = entries.filter((e) => e.race_id === raceId);
    const active = field.filter((e) => e.status === "active");
    const name = (e: Row) => horseName.get(e.horse_id ?? null) ?? "";
    const scored = (value: (e: Row) => unknown): HorseScore[] => active.flatMap((e) => {
      const score = num(value(e));
      return score === null ? [] : [{ horse_number: Number(e.horse_number), horse_name: name(e), score: Math.round(score * 10) / 10 }];
    });
    let basis: ScoreBasis | null = null;
    let scores: HorseScore[] = [];
    const complete = (list: HorseScore[]) => active.length > 0 && list.length === active.length;
    // 1. 確定済みの予想
    const locked = newest(predictions.filter((p) => p.race_id === raceId && p.status === "locked"), "predicted_at");
    if (locked) {
      const own = evaluations.filter((e) => e.prediction_id === locked.prediction_id);
      const list = scored((entry) => own.find((e) => e.entry_id === entry.entry_id)?.score);
      if (complete(list)) { basis = "formal"; scores = list; }
    }
    // 2. 暫定予想。項目ごとの欠測が違う馬どうしを比べないよう、評価の8割以上がある場合だけ使う
    if (!basis) {
      const ranking = listOf(options.provisional?.find((p) => p.race_id === raceId)?.ranking);
      const list = scored((entry) => {
        const row = ranking.find((h) => h.horse_number === entry.horse_number);
        return Number(row?.covered_weight ?? 0) >= 0.8 ? row?.score : null;
      });
      if (complete(list)) { basis = "provisional"; scores = list; }
    }
    // 3. 近走からの計算。レース当日以降の成績は使わない
    let reason: string | null = null;
    if (!basis) {
      const snapshot = newest(snapshots.filter((s) => s.race_id === raceId && obj(s.evidence_json ?? {}).research), "captured_at");
      const researched = listOf(obj(obj(snapshot?.evidence_json ?? {}).research ?? {}).horses);
      const result = conditionScores(active.map((e) => collectPastRuns(
        date, listOf(researched.find((h) => h.horse_number === e.horse_number)?.recent_runs), runsByHorse.get(e.horse_id) ?? [],
      )), { date, distance_m: num(courseById.get(race.course_id)?.distance_m) });
      if (active.length > 0 && result.known / active.length >= FORM_MIN_KNOWN) {
        basis = result.timed ? "form_timed" : "form";
        scores = active.map((e, i) => ({ horse_number: Number(e.horse_number), horse_name: name(e), score: result.scores[i]!.score }));
      } else reason = active.length ? `近走の着順がある馬が${active.length}頭中${result.known}頭のため計算していません` : "出走馬が未取得です";
    }
    const metrics = basis ? raceMetrics(scores) : null;
    if (basis && !metrics) reason = "5頭未満のため計算していません";
    const track = trackName.get(courseTrack.get(race.course_id ?? null) ?? null) ?? "不明";
    return {
      race_id: raceId, track, race_no: Number(race.race_number),
      race_name: String(race.name ?? `${track}${String(race.race_number)}R`),
      scheduled_start_at: str(race, "scheduled_start_at"),
      started: Date.parse(str(race, "scheduled_start_at")) <= Date.parse(now),
      entry_count: active.length, requested: options.requested?.has(raceId) ?? false,
      basis, metrics, unavailable_reason: reason, ranking: sortScores(scores),
    };
  });

  const bias = new Map<string, DrawBias>();
  for (const race of races) {
    const official = results.filter((r) => r.race_id === race.race_id && r.official_status === "official")
      .sort((a, b) => Number(b.revision) - Number(a.revision))[0];
    if (!official || !Array.isArray(official.finish_order_json)) continue;
    const field = entries.filter((e) => e.race_id === race.race_id);
    const draws = field.map((e) => Number(e.draw_number)).filter((d) => d > 0);
    if (!draws.length) continue;
    const half = Math.max(...draws) / 2;
    const row = bias.get(race.track) ?? { track: race.track, settled_races: 0, inner_top3: 0, top3: 0 };
    row.settled_races++;
    for (const n of official.finish_order_json.flat().slice(0, 3)) {
      const draw = Number(field.find((e) => e.horse_number === n)?.draw_number);
      if (!(draw > 0)) continue;
      row.top3++;
      if (draw <= half) row.inner_top3++;
    }
    bias.set(race.track, row);
  }
  const upcoming = races.filter((r) => !r.started);
  const scope = upcoming.length ? upcoming : races;
  return {
    date, computed_at: now, races,
    confidence_order: rankRaces(scope, "confidence").map((r) => r.race_id),
    concentration_order: rankRaces(scope, "concentration").map((r) => r.race_id),
    ranked_scope: upcoming.length ? "upcoming" : "all",
    draw_bias: [...bias.values()],
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

export interface FrontDeskContext {
  repo: Repository;
  now: string;
  provisional?: Row[];
  runner?: { online: boolean; last_seen_at: string | null };
}

export class FrontDeskStore {
  constructor(private storage: PredictionDeskStorage) {}

  private async load(): Promise<State> {
    return (await this.storage.get<State>(KEY)) ?? { messages: [], jobs: [] };
  }
  private async save(state: State) {
    // 進行中のジョブは件数の上限で消さない。
    const active = state.jobs.filter((j) => j.status === "queued" || j.status === "running");
    const done = state.jobs.filter((j) => j.status === "completed" || j.status === "failed");
    const kept = new Set([...active, ...done.slice(-Math.max(0, MAX_JOBS - active.length))]);
    await this.storage.put(KEY, {
      messages: state.messages.slice(-MAX_MESSAGES),
      jobs: state.jobs.filter((j) => kept.has(j)),
    });
  }
  private say(state: State, role: FrontDeskMessage["role"], text: string, now: string, extra: Partial<FrontDeskMessage> = {}) {
    state.messages.push({ id: crypto.randomUUID(), role, text, created_at: now, ...extra });
  }
  private enqueue(state: State, now: string, job: Pick<FrontDeskJob, "kind" | "target" | "question">) {
    state.jobs.push({
      job_id: `front-${jstDate(now)}-${crypto.randomUUID()}`, status: "queued", date: jstDate(now), attempts: 0,
      worker_id: null, race_id: null, model: null, error: null, created_at: now, started_at: null, updated_at: now, ...job,
    });
  }
  private board(state: State, context: FrontDeskContext, date = jstDate(context.now)) {
    return frontDeskBoard(context.repo, {
      date, now: context.now, provisional: context.provisional,
      requested: new Set(state.jobs.flatMap((j) => (j.kind === "fetch" && j.race_id ? [j.race_id] : []))),
    });
  }

  /** 取得依頼を受け付け、本人への返事を返す。 */
  private async acceptFetch(state: State, targets: RaceTarget[], context: FrontDeskContext): Promise<{ text: string; race_ids: string[] }> {
    const { now } = context;
    const date = jstDate(now);
    if (targets.length > FRONT_DESK_MAX_FETCH_PER_MESSAGE)
      return { text: `一度に頼めるのは${FRONT_DESK_MAX_FETCH_PER_MESSAGE}レースまでです。分けて頼んでください。`, race_ids: [] };
    const board = await this.board(state, context);
    const same = (a: RaceTarget, b: RaceTarget) => a.track === b.track && a.race_no === b.race_no;
    const lines: string[] = [];
    const ids: string[] = [];
    const accepted: string[] = [];
    let used = state.jobs.filter((j) => j.kind === "fetch" && j.date === date).length;
    for (const target of targets) {
      const saved = board.races.find((r) => same(r, target));
      if (saved) {
        ids.push(saved.race_id);
        lines.push(`${raceLabel(target)}は取得済みです。`);
      } else if (state.jobs.some((j) => j.target && j.date === date && ["queued", "running"].includes(j.status) && same(j.target, target))) {
        lines.push(`${raceLabel(target)}は取得の途中です。`);
      } else if (used >= FRONT_DESK_MAX_FETCH_PER_DAY) {
        lines.push(`${raceLabel(target)}は、本日の取得の上限（${FRONT_DESK_MAX_FETCH_PER_DAY}レース）に達したため受け付けていません。`);
      } else {
        used++;
        accepted.push(raceLabel(target));
        this.enqueue(state, now, { kind: "fetch", target, question: null });
      }
    }
    if (accepted.length) lines.unshift(`${accepted.join("、")}の出馬表を取りに行きます。1レースに数分かかります。`);
    return { text: lines.join("\n"), race_ids: ids };
  }

  private async receive(input: Row, context: FrontDeskContext) {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    requireCondition(text.length > 0 && text.length <= FRONT_DESK_MAX_TEXT, `メッセージは1〜${FRONT_DESK_MAX_TEXT}文字です`);
    const state = await this.load();
    this.say(state, "user", text, context.now);
    const intent = parseFrontDeskIntent(text);
    if (intent.kind === "fetch") {
      const reply = await this.acceptFetch(state, intent.targets, context);
      this.say(state, "assistant", reply.text, context.now, { race_ids: reply.race_ids });
    } else if (intent.kind === "other_day") {
      this.say(state, "assistant", "取得できるのは本日のレースだけです。", context.now);
    } else if (intent.kind === "incomplete") {
      this.say(state, "assistant", `${intent.tracks.join("、") || "どの競馬場"}の何レースかを教えてください。例: 高知の10Rと11R`, context.now);
    } else {
      requireCondition(state.jobs.filter((j) => j.kind === "ask" && ["queued", "running"].includes(j.status)).length < 3,
        "前の質問に回答中です。少し待ってから送ってください", 409);
      this.enqueue(state, context.now, { kind: "ask", target: null, question: text });
    }
    await this.save(state);
  }

  private async view(context: FrontDeskContext) {
    const state = await this.load();
    const date = jstDate(context.now);
    const active = state.jobs.filter((j) => j.status === "queued" || j.status === "running");
    return {
      model: FRONT_DESK_MODEL,
      tracks: FRONT_DESK_TRACKS,
      messages: state.messages.slice(-60),
      active_jobs: active,
      fetch_used: state.jobs.filter((j) => j.kind === "fetch" && j.date === date).length,
      fetch_limit: FRONT_DESK_MAX_FETCH_PER_DAY,
      board: await this.board(state, context),
      runner: {
        // 長いAI呼出し中は生存通知が止まるため、実行中のジョブがあれば稼働中とみなす。
        online: Boolean(context.runner?.online) || active.some((j) => j.status === "running"),
        last_seen_at: context.runner?.last_seen_at ?? null,
      },
    };
  }

  private async claim(input: Row, now: string) {
    const worker = str(input, "worker_id");
    const state = await this.load();
    for (const job of state.jobs.filter((j) => j.status === "running")) {
      // ランナーは1つずつ処理する。同じランナーが次を取りに来たら、残っている実行中は中断されたもの。
      if (job.worker_id !== worker && Date.parse(now) - Date.parse(job.updated_at) < STALE_MS) continue;
      if (job.attempts >= MAX_ATTEMPTS) this.finishFailed(state, job, "処理が途中で止まりました", now);
      else Object.assign(job, { status: "queued", updated_at: now });
    }
    const job = state.jobs.find((j) => j.status === "queued");
    if (job) Object.assign(job, { status: "running", attempts: job.attempts + 1, worker_id: worker, started_at: now, updated_at: now });
    await this.save(state);
    return { job: job ?? null, history: job?.kind === "ask" ? this.historyBefore(state, job) : [] };
  }
  /** 質問自身より前の会話だけを渡す。 */
  private historyBefore(state: State, job: FrontDeskJob) {
    const index = state.messages.findIndex((m) => m.role === "user" && m.text === job.question && m.created_at === job.created_at);
    return state.messages.slice(0, index < 0 ? undefined : index).slice(-8);
  }

  private finishFailed(state: State, job: FrontDeskJob, error: string, now: string, answer?: FrontDeskBoard) {
    Object.assign(job, { status: "failed", error, updated_at: now });
    if (job.kind === "fetch" && job.target)
      this.say(state, "assistant", `${raceLabel(job.target)}を取得できませんでした。${error}。`, now, { tone: "error" });
    else
      this.say(state, "assistant", answer
        ? `AIの回答を作れなかったため、計算結果だけをお伝えします。\n${boardSummary(answer)}`
        : "AIの回答を作れませんでした。もう一度送ってください。", now, {
        tone: "error",
        race_ids: answer ? [...new Set([answer.confidence_order[0], answer.concentration_order[0]].filter((v): v is string => Boolean(v)))] : [],
      });
  }

  private async finish(jobId: string, outcome: "complete" | "fail", input: Row, context: FrontDeskContext) {
    const { now } = context;
    const state = await this.load();
    const job = state.jobs.find((j) => j.job_id === jobId);
    if (!job) throw new DomainError("窓口のジョブが見つかりません", 404);
    // 返事だけが届かずに送り直された完了は、そのまま受け取る。
    if (outcome === "complete" && job.status === "completed") return { job };
    requireCondition(job.status === "running", "このジョブは実行中ではありません", 409);
    const board = await this.board(state, context, job.date);
    if (outcome === "fail") {
      this.finishFailed(state, job, typeof input.error === "string" ? input.error.slice(0, 300) : "原因を確認できませんでした", now, board);
    } else if (job.kind === "fetch") {
      const race = board.races.find((r) => r.race_id === input.race_id);
      requireCondition(race && race.track === job.target?.track && race.race_no === job.target.race_no, "取得したレースがDBにありません", 409);
      Object.assign(job, { status: "completed", race_id: race.race_id, model: input.model ?? null, updated_at: now });
      const note = typeof input.note === "string" && input.note ? `\n${input.note.slice(0, 300)}` : "";
      this.say(state, "assistant", `取得しました。${describeRace(race)}${note}${input.read_from === "search_summary" ? `\n${SEARCH_SUMMARY_NOTE}` : ""}`, now, { race_ids: [race.race_id], model: job.model });
    } else {
      const answer = parseFrontDeskAnswer(obj(input.answer));
      const mentioned = answer.races.map((v) => v.normalize("NFKC").replace(/\s+/gu, ""));
      let text = answer.reply;
      let ids = board.races.filter((r) => mentioned.includes(raceLabel(r))).map((r) => r.race_id);
      // AIが挙げた取得は、本人が直近に自分で書いた競馬場のものだけ受け付ける。
      const own = state.messages.filter((m) => m.role === "user").slice(-4).map((m) => m.text.normalize("NFKC")).join("\n");
      const targets = answer.fetch.filter((t) => own.includes(t.track) && new RegExp(`(?<!\\d)${t.race_no}(?!\\d)`, "u").test(own));
      if (targets.length) {
        const accepted = await this.acceptFetch(state, targets, context);
        text += `\n${accepted.text}`;
        ids = [...new Set([...ids, ...accepted.race_ids])];
      }
      Object.assign(job, { status: "completed", model: input.model ?? null, updated_at: now });
      this.say(state, "assistant", text, now, { race_ids: ids, model: job.model });
    }
    await this.save(state);
    return { job };
  }

  async route(request: Request, context: FrontDeskContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/front-desk/, "");
    if (request.method === "GET" && path === "") return json(await this.view(context));
    if (request.method === "GET" && path === "/requested") {
      const date = url.searchParams.get("date");
      return json({ race_ids: (await this.load()).jobs.flatMap((j) => (j.kind === "fetch" && j.race_id && j.date === date ? [j.race_id] : [])) });
    }
    requireCondition(request.method === "POST", "窓口のルートが見つかりません", 404);
    const text = await request.text();
    requireCondition(text.length <= 64 * 1024, "送信内容が大きすぎます", 413);
    let input: Row;
    try { input = obj(JSON.parse(text)); } catch { throw new DomainError("JSONの形式が不正です", 400); }
    if (path === "/messages") {
      await this.receive(input, context);
      return json(await this.view(context), 201);
    }
    if (path === "/jobs/claim") return json(await this.claim(input, context.now));
    const match = path.match(/^\/jobs\/([^/]+)\/(complete|fail)$/);
    if (match) return json(await this.finish(decodeURIComponent(match[1]!), match[2] as "complete" | "fail", input, context));
    throw new DomainError("窓口のルートが見つかりません", 404);
  }
}
