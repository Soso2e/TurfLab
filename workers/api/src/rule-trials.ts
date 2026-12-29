/**
 * ルールモデルの比較予想。通常予想のジョブ・会話・収支・仮想資金とは保存先を分ける。
 * 発走前に登録した1レースを、共通ルールだけ／検証中モデル／機械買い（指数上位3頭）で比べる。
 * 失敗・間に合わなかったもの・見送りも消さずに残す。
 */
import { normalizeTrackName } from "../../../packages/shared/src/course-catalog";
import { DomainError, hash, type Row } from "../../../packages/shared/src/domain";
import { validateForecast } from "../../../packages/shared/src/forecast-contract";
import {
  DEFAULT_PREDICTION_DESK_MODELS,
  evaluateLearningExclusion,
  normalizeRaceInput,
  predictionDeskRaceKey,
  type PredictionDeskRaceInput,
} from "../../../packages/shared/src/prediction-desk";
import type { Repository } from "../../../packages/shared/src/repository";
import {
  isDevelopmentRace,
  RULE_MODEL_REGISTRY,
  ruleModelKey,
  selectRuleModels,
  type RuleModelRegistry,
} from "../../../packages/shared/src/rule-models";
import {
  BASELINE_ARM_ID,
  buildRuleTrialReport,
  MECHANICAL_ARM_ID,
  mechanicalIndexTop3,
  MISS_CATEGORY_LABELS,
  parseRuleTrialOutput,
  RULE_TRIAL_BUDGET_YEN,
  summarizeArm,
  toOddsFreeRaceInput,
  top3Horses,
  type MissCategory,
  type RuleTrial,
  type RuleTrialArm,
  type RuleTrialRow,
} from "../../../packages/shared/src/rule-trials";
import { runningStyle } from "../../../packages/shared/src/run-record";
import { financialOutcome } from "./betting";
import { resolveRace } from "./manual-flow";

export interface RuleTrialStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}
interface Context { repo?: Repository; now: string }
interface QueueItem { trial_id: string; arm_id: string }
interface TrialResult {
  revision: number;
  official_status: "official" | "cancelled";
  finish_order_json: number[][];
  entry_status_json: Record<string, string>;
  payouts: Row[];
  source: string;
  source_url: string | null;
  recorded_at: string;
}
interface MarketReference { horse_number: number; odds: number | null; retrieved_at: string | null }

export type RuleTrialEnrollment =
  | { status: "registered" | "already_registered"; trial: RuleTrial }
  | { status: "skipped"; reason: string };

const MONTHS = "rule-trial-months";
const QUEUE = "rule-trial-queue";
const PINS = "rule-model-pins";
const indexKey = (month: string) => `rule-trial-index:${month}`;
const trialKey = (id: string) => `rule-trial:${id}`;
const promptKey = (id: string, arm: string) => `rule-trial-prompt:${id}:${arm}`;
const marketKey = (id: string) => `rule-trial-market:${id}`;
const resultKey = (id: string) => `rule-trial-result:${id}`;
/** ローカルAIの制限時間（15分）を2回分と余裕。 */
const ARM_LEASE_MS = 35 * 60_000;
const MAX_CLAIMS = 3;
const FACT_LIMIT = 30;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

/** 公式の過去走だけから、直接対決と当日の前残りを数える。無ければ未確認と書く。 */
export async function buildTrialFacts(repo: Repository | undefined, race: PredictionDeskRaceInput): Promise<string[]> {
  const unknown = ["直接対決: 未確認（保存済みの対戦記録なし）", "当日の先のレースの勝ち馬の脚質: 未確認"];
  if (!repo) return unknown;
  const performances = await repo.list("performances");
  const names = new Map((await repo.list("horses")).map((h) => [String(h.horse_id), text(h.horse_name)]));
  const byName = new Map(race.horses.map((h) => [h.horse_name, h.horse_number]));
  const track = normalizeTrackName(race.track);
  const past = new Map<string, { number: number; finish: number }[]>();
  const styles: string[] = [];
  for (const p of performances) {
    const date = text(p.run_date_jst), no = Number(p.race_number), finish = Number(p.finish_position);
    if (!date || !p.track || !Number.isInteger(no) || no < 1 || !Number.isInteger(finish) || finish < 1) continue;
    const runTrack = normalizeTrackName(p.track);
    if (date === race.date_jst && runTrack === track && no < race.race_no && finish === 1) {
      const style = runningStyle(p.corner_positions_json ?? [], p.field_size ?? null);
      if (style) styles.push(style);
    }
    const number = byName.get(text(p.horse_name) || names.get(String(p.horse_id)) || "");
    if (number === undefined || date >= race.date_jst) continue;
    const key = `${date} ${runTrack}${no}R${p.distance_m ? ` ${p.distance_m}m` : ""}`;
    const list = past.get(key) ?? [];
    if (!list.some((r) => r.number === number)) list.push({ number, finish });
    past.set(key, list);
  }
  const meetings = [...past.entries()].filter(([, r]) => r.length >= 2).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, FACT_LIMIT)
    .map(([key, r]) => `直接対決 ${key}: ${r.sort((a, b) => a.finish - b.finish).map((h) => `${h.number}番 ${h.finish}着`).join("、")}`);
  const front = styles.filter((s) => s === "逃げ" || s === "先行").length;
  return [
    ...(meetings.length ? meetings : [unknown[0]]),
    styles.length ? `当日の先のレースの勝ち馬の脚質: 逃げ・先行 ${front}/${styles.length}（通過順を確認できたレースだけ）` : unknown[1],
  ];
}

export class RuleTrialStore {
  constructor(private storage: RuleTrialStorage, private registry: RuleModelRegistry = RULE_MODEL_REGISTRY) {}

  private async load(id: string): Promise<RuleTrial> {
    const trial = await this.storage.get<RuleTrial>(trialKey(id));
    if (!trial) throw new DomainError("比較予想が見つかりません", 404);
    return trial;
  }
  private save(trial: RuleTrial) { return this.storage.put(trialKey(trial.trial_id), trial); }
  private async queue() { return (await this.storage.get<QueueItem[]>(QUEUE)) ?? []; }
  private async dequeue(item: QueueItem) {
    await this.storage.put(QUEUE, (await this.queue()).filter((q) => q.trial_id !== item.trial_id || q.arm_id !== item.arm_id));
  }

  /** 同じID・版のまま中身が変わったモデルは受け付けない。改訂は新しい版で登録する。 */
  private async pinModels(models: { id: string; version: string; sha256: string }[]) {
    const pins = { ...((await this.storage.get<Record<string, string>>(PINS)) ?? {}) };
    let changed = false;
    for (const m of models) {
      const key = ruleModelKey(m);
      if (pins[key] && pins[key] !== m.sha256)
        throw new DomainError(`${key}の本文が登録済みのものと違います。改訂は新しい版で登録してください`, 409);
      if (!pins[key]) { pins[key] = m.sha256; changed = true; }
    }
    if (changed) await this.storage.put(PINS, pins);
  }

  async enroll(rawInput: unknown, ctx: Context, aiModel?: string | null): Promise<RuleTrialEnrollment> {
    const original = normalizeRaceInput(rawInput);
    original.track = normalizeTrackName(original.track);
    const id = predictionDeskRaceKey(original);
    const pinnedModel = text(aiModel) || DEFAULT_PREDICTION_DESK_MODELS[0];
    // Codex側は内部で別のAIへ切り替わるため、固定できるローカルGeminiだけを認める。
    if (!/^gemini-[a-z0-9.-]+$/.test(pinnedModel)) throw new DomainError("比較予想のAIモデルはgemini系だけです");
    const existing = await this.storage.get<RuleTrial>(trialKey(id));
    if (existing) return { status: "already_registered", trial: existing };
    const selection = selectRuleModels(original, this.registry);
    if (!selection.testing.length) return { status: "skipped", reason: "条件に合う検証中モデルがありません" };

    const core = ctx.repo
      ? await resolveRace(ctx.repo, { date_jst: original.date_jst, track: original.track, race_no: original.race_no }).catch(() => null)
      : null;
    const starts = [original.scheduled_start_at_jst, text(core?.scheduled_start_at)].map((s) => Date.parse(s)).filter(Number.isFinite);
    const start = new Date(Math.min(...starts)).toISOString();
    if (ctx.now >= start) return { status: "skipped", reason: "発走時刻を過ぎているため登録できません" };
    if (core && (await ctx.repo!.list("race_results")).some((r) => r.race_id === core.race_id))
      return { status: "skipped", reason: "結果が登録済みのレースは対象にできません" };
    await this.pinModels(selection.testing);

    const { raceInput, removed } = toOddsFreeRaceInput(original);
    const facts = await buildTrialFacts(ctx.repo, raceInput);
    const inputSha = await hash({ raceInput, facts });
    const arm = (partial: Partial<RuleTrialArm> & Pick<RuleTrialArm, "arm_id" | "kind" | "label">): RuleTrialArm => ({
      rule_model: null, forecaster_id: null, status: "queued", claims: 0, started_at: null, completed_at: null,
      selected_model: null, common_rules_sha256: null, system_prompt_sha256: null, prompt_sha256: null,
      output: null, bets: [], axis: [], partners: [], forecast: null, forecast_errors: [], error: null, ...partial,
    });
    const manifests = selection.testing.map((ref) => this.registry.models.find((m) => ruleModelKey(m) === ruleModelKey(ref))!);
    const mechanical = mechanicalIndexTop3(raceInput);
    const arms: RuleTrialArm[] = [
      arm({ arm_id: BASELINE_ARM_ID, kind: "common", label: "共通ルールだけ", forecaster_id: "rule-common" }),
      ...selection.testing.map((ref, i) => arm({
        arm_id: ruleModelKey(ref), kind: "rule_model", label: ref.name, rule_model: ref, forecaster_id: manifests[i].forecaster_id,
      })),
      mechanical.ok
        ? arm({ arm_id: MECHANICAL_ARM_ID, kind: "mechanical", label: "機械買い（指数上位3頭）", status: "completed", completed_at: ctx.now,
            axis: [mechanical.ranked[0]], partners: mechanical.ranked.slice(1), bets: [mechanical.bet] })
        : arm({ arm_id: MECHANICAL_ARM_ID, kind: "mechanical", label: "機械買い（指数上位3頭）", status: "insufficient", error: mechanical.reason }),
    ];
    const trial: RuleTrial = {
      schema_version: "rule-trial-v1", trial_id: id, race_key: id, race_id: core ? String(core.race_id) : null,
      created_at: ctx.now, scheduled_start_at: start, ai_model: pinnedModel,
      race_input: raceInput, facts, removed_market_text: removed, input_sha256: inputSha,
      is_development: manifests.some((m) => isDevelopmentRace(m, original)),
      arms, classifications: [], real_money: false,
    };
    await this.save(trial);
    // 人気上位3頭は結果が出た後の参考値だけに使う。予想側の入力には渡さない。
    await this.storage.put(marketKey(id), original.horses.map((h): MarketReference => ({
      horse_number: h.horse_number, odds: h.odds, retrieved_at: h.retrieved_at ?? original.retrieved_at,
    })));
    const month = original.date_jst.slice(0, 7);
    const months = (await this.storage.get<string[]>(MONTHS)) ?? [];
    if (!months.includes(month)) await this.storage.put(MONTHS, [...months, month].sort());
    await this.storage.put(indexKey(month), [...((await this.storage.get<string[]>(indexKey(month))) ?? []), id]);
    // どちらかがいつも先だと締切に間に合う率が偏るため、レースごとに順番を変える。
    const queued = arms.filter((a) => a.status === "queued").map((a) => ({ trial_id: id, arm_id: a.arm_id }));
    if (parseInt(inputSha[0], 16) % 2) queued.reverse();
    await this.storage.put(QUEUE, [...(await this.queue()), ...queued]);
    return { status: "registered", trial };
  }

  /** 通常予想の処理を止めないための登録。失敗しても理由だけ返す。 */
  async tryEnroll(rawInput: unknown, ctx: Context): Promise<Record<string, unknown>> {
    try {
      const r = await this.enroll(rawInput, ctx);
      return r.status === "skipped" ? { ...r } : { status: r.status, trial_id: r.trial.trial_id, arms: r.trial.arms.map((a) => a.arm_id) };
    } catch (error) {
      return { status: "skipped", reason: error instanceof Error ? error.message.slice(0, 300) : "比較予想を登録できませんでした" };
    }
  }

  async claimNext(now: string): Promise<Record<string, unknown> | null> {
    for (const item of await this.queue()) {
      const trial = await this.storage.get<RuleTrial>(trialKey(item.trial_id));
      const arm = trial?.arms.find((a) => a.arm_id === item.arm_id);
      if (!trial || !arm) { await this.dequeue(item); continue; }
      const leased = arm.status === "running" && Date.parse(now) - Date.parse(arm.started_at ?? now) < ARM_LEASE_MS;
      if (now >= trial.scheduled_start_at) {
        // 実行中の結果はcompleteで受け取り、発走後ならlateとして残す。
        if (leased) continue;
        arm.status = "late"; arm.completed_at = now; arm.error = "発走時刻までに予想できませんでした";
        await this.save(trial); await this.dequeue(item); continue;
      }
      if (leased) continue;
      if (arm.claims >= MAX_CLAIMS) {
        arm.status = "failed"; arm.completed_at = now; arm.error = `${MAX_CLAIMS}回とも完了しませんでした`;
        await this.save(trial); await this.dequeue(item); continue;
      }
      arm.status = "running"; arm.claims++; arm.started_at = now;
      await this.save(trial);
      return {
        job_id: `${trial.trial_id}:${arm.arm_id}`, kind: "rule_trial", trial_id: trial.trial_id, arm_id: arm.arm_id,
        ai_model: trial.ai_model, rule_model: arm.rule_model, forecaster_id: arm.forecaster_id,
        race_input: trial.race_input, facts: trial.facts, input_sha256: trial.input_sha256,
        created_at: trial.created_at, scheduled_start_at: trial.scheduled_start_at,
      };
    }
    return null;
  }

  private async runningArm(input: Row): Promise<{ trial: RuleTrial; arm: RuleTrialArm; item: QueueItem }> {
    const trial = await this.load(text(input.trial_id));
    const arm = trial.arms.find((a) => a.arm_id === text(input.arm_id));
    if (!arm) throw new DomainError("比較予想の枠が見つかりません", 404);
    if (arm.status !== "running") throw new DomainError("実行中でない比較予想は変更できません", 409);
    return { trial, arm, item: { trial_id: trial.trial_id, arm_id: arm.arm_id } };
  }

  async complete(input: Row, now: string): Promise<RuleTrialArm> {
    const { trial, arm, item } = await this.runningArm(input);
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    arm.completed_at = now;
    arm.selected_model = text(input.selected_model) || null;
    arm.common_rules_sha256 = text(input.common_rules_sha256) || null;
    arm.system_prompt_sha256 = text(input.system_prompt_sha256) || null;
    arm.prompt_sha256 = prompt ? await hash(prompt) : null;
    try {
      if (!prompt || !arm.common_rules_sha256 || !arm.system_prompt_sha256) throw new Error("再現に必要な記録（指示文・ルールのハッシュ）がありません");
      if (arm.selected_model !== trial.ai_model) throw new Error(`AIモデルが固定と違います（${arm.selected_model ?? "不明"}）`);
      if (arm.rule_model && text(input.rule_model_sha256) !== arm.rule_model.sha256) throw new Error("ルールモデルの本文が登録と違います");
      if (prompt.includes("オッズ一覧")) throw new Error("指示文にオッズ欄が含まれています");
      const other = trial.arms.find((a) => a !== arm && a.status === "completed" && a.common_rules_sha256);
      if (other && (other.common_rules_sha256 !== arm.common_rules_sha256 || other.system_prompt_sha256 !== arm.system_prompt_sha256))
        throw new Error("比較の途中で共通ルールかシステムプロンプトが変わりました");
      const parsed = parseRuleTrialOutput(input.output, trial.race_input);
      Object.assign(arm, parsed);
      const checked = input.forecast ? validateForecast(input.forecast, trial.race_input.horses.map((h) => h.horse_number)) : null;
      if (checked?.ok && checked.forecast.forecaster.id === arm.forecaster_id) arm.forecast = checked.forecast;
      else arm.forecast_errors = checked && !checked.ok ? checked.errors.slice(0, 8)
        : Array.isArray(input.forecast_errors) ? input.forecast_errors.map(String).slice(0, 8) : ["数値予測なし"];
      arm.status = now >= trial.scheduled_start_at ? "late" : "completed";
      arm.error = arm.status === "late" ? "完了が発走後のため集計しません" : null;
    } catch (error) {
      arm.status = "failed";
      arm.error = error instanceof Error ? error.message.slice(0, 500) : "比較予想を検査できませんでした";
    }
    if (prompt) await this.storage.put(promptKey(trial.trial_id, arm.arm_id), prompt);
    await this.save(trial); await this.dequeue(item);
    return arm;
  }

  async fail(input: Row, now: string): Promise<RuleTrialArm> {
    const { trial, arm, item } = await this.runningArm(input);
    arm.status = "failed"; arm.completed_at = now; arm.error = (text(input.error) || "RULE_TRIAL_FAILED").slice(0, 500);
    if (typeof input.prompt === "string" && input.prompt) {
      arm.prompt_sha256 = await hash(input.prompt);
      await this.storage.put(promptKey(trial.trial_id, arm.arm_id), input.prompt);
    }
    await this.save(trial); await this.dequeue(item);
    return arm;
  }

  /** Coreにレース登録が無いとき用の公式結果。訂正は新しいrevisionとして足す。 */
  async recordResult(input: Row, now: string): Promise<TrialResult> {
    const trial = await this.load(text(input.trial_id) || text(input.race_key));
    if (now < trial.scheduled_start_at) throw new DomainError("発走前に結果は登録できません", 409);
    const status = text(input.official_status) || "official";
    if (status !== "official" && status !== "cancelled") throw new DomainError("official_statusはofficialかcancelledです");
    const source = text(input.source);
    if (!source) throw new DomainError("結果の出典（source）が必要です");
    const known = new Set(trial.race_input.horses.map((h) => h.horse_number));
    const order = (Array.isArray(input.finish_order) ? input.finish_order : []).map((g) => (Array.isArray(g) ? g : [g]).map(Number));
    const flat = order.flat();
    if (flat.some((n) => !known.has(n)) || new Set(flat).size !== flat.length) throw new DomainError("着順の馬番が出走馬と合いません");
    const entryStatus: Record<string, string> = {};
    for (const n of Array.isArray(input.scratched) ? input.scratched.map(Number) : []) {
      if (!known.has(n) || flat.includes(n)) throw new DomainError("取消の馬番が不正です");
      entryStatus[String(n)] = "scratched";
    }
    const payouts = (Array.isArray(input.trio_payouts) ? input.trio_payouts : []).map((p): Row => {
      const row = (p && typeof p === "object" ? p : {}) as Row;
      const selections = (Array.isArray(row.selections) ? row.selections.map(Number) : []).sort((a, b) => a - b);
      const amount = Number(row.payout_per_100_yen);
      if (selections.length !== 3 || selections.some((n) => !flat.includes(n)) || !Number.isInteger(amount) || amount < 100)
        throw new DomainError("三連複の払戻が不正です");
      return { ticket_type: "trio", selections_json: selections, payout_per_100_yen: amount, refund_rule_json: null };
    });
    if (status === "official" && (flat.length < 3 || !payouts.length)) throw new DomainError("3着までの着順と三連複の払戻が必要です");
    const revisions = (await this.storage.get<TrialResult[]>(resultKey(trial.trial_id))) ?? [];
    const result: TrialResult = {
      revision: revisions.length + 1, official_status: status, finish_order_json: order, entry_status_json: entryStatus, payouts,
      source, source_url: text(input.source_url) || null, recorded_at: now,
    };
    await this.storage.put(resultKey(trial.trial_id), [...revisions, result]);
    return result;
  }

  private async trials(filter: { from?: string; to?: string; track?: string } = {}): Promise<RuleTrial[]> {
    const out: RuleTrial[] = [];
    for (const month of (await this.storage.get<string[]>(MONTHS)) ?? []) {
      if ((filter.from && month < filter.from.slice(0, 7)) || (filter.to && month > filter.to.slice(0, 7))) continue;
      for (const id of (await this.storage.get<string[]>(indexKey(month))) ?? []) {
        const [date, track] = id.split("|");
        if ((filter.from && date < filter.from) || (filter.to && date > filter.to) || (filter.track && track !== normalizeTrackName(filter.track))) continue;
        const trial = await this.storage.get<RuleTrial>(trialKey(id));
        if (trial) out.push(trial);
      }
    }
    return out;
  }

  /** 結果は毎回、最新の公式結果から計算する。Coreの公式結果を優先する。 */
  private async rowBuilder(repo?: Repository) {
    const coreIds = new Map<string, string[]>();
    let results: Row[] = [], payouts: Row[] = [];
    if (repo) {
      const [races, courses, tracks] = await Promise.all([repo.list("races"), repo.list("course_layouts"), repo.list("tracks")]);
      [results, payouts] = await Promise.all([repo.list("race_results"), repo.list("payouts")]);
      const trackByCourse = new Map(courses.map((c) => [c.course_id, tracks.find((t) => t.track_id === c.track_id)?.name]));
      for (const r of races) {
        const key = `${r.race_date_jst}|${normalizeTrackName(trackByCourse.get(r.course_id))}|${r.race_number}`;
        coreIds.set(key, [...(coreIds.get(key) ?? []), String(r.race_id)]);
      }
    }
    return async (trial: RuleTrial) => {
      const ids = coreIds.get(trial.race_key) ?? [];
      const core = results.filter((r) => ids.includes(String(r.race_id)) && ["official", "cancelled"].includes(String(r.official_status)))
        .sort((a, b) => Number(b.revision) - Number(a.revision))[0];
      const own = ((await this.storage.get<TrialResult[]>(resultKey(trial.trial_id))) ?? []).at(-1);
      const result: Row | null = core ?? (own as unknown as Row | undefined) ?? null;
      const resultPayouts = core ? payouts.filter((p) => p.result_id === core.result_id) : own?.payouts ?? [];
      const trio = resultPayouts.filter((p) => p.ticket_type === "trio" && p.refund_rule_json == null).map((p) => Number(p.payout_per_100_yen));
      const cancelled = result?.official_status === "cancelled";
      // 払戻が未登録のうちは、外れと区別できないので確定扱いにしない。
      const settlement: RuleTrialRow["settlement"] = !result ? "pending" : cancelled ? "cancelled" : trio.length ? "settled" : "pending";
      const placed = settlement === "settled" ? top3Horses(result!.finish_order_json) : [];
      const status = (result?.entry_status_json ?? {}) as Record<string, string>;
      const out = (n: number) => ["scratched", "cancelled", "excluded"].includes(String(status[String(n)]));
      const exclusion = settlement === "settled"
        ? evaluateLearningExclusion({ trio_payout_per_100_yen: Math.max(...trio), is_final_race: trial.race_input.is_final_race }) : null;
      const row = (arm: RuleTrialArm): RuleTrialRow => {
        const scored = arm.status === "completed" && settlement === "settled";
        const money = scored ? arm.bets.map((b) => ({ ...financialOutcome(
          { ticket_type: b.ticket_type, selections_json: b.selections, amount_yen: b.amount_yen }, result!, resultPayouts), amount: b.amount_yen })) : [];
        const axis = arm.axis[0];
        const axisTop3 = scored && axis !== undefined && !out(axis) ? placed.includes(axis) : null;
        const others = placed.filter((n) => n !== axis);
        const picks = [...arm.axis.slice(1), ...arm.partners];
        const hit = scored ? money.some((m) => m.payout > 0) : null;
        const facts: string[] = [];
        if (scored && arm.bets.length && !hit) {
          const missed = others.filter((n) => !picks.includes(n));
          if (axisTop3 === null) facts.push(`軸${axis}番が取消`);
          else if (!axisTop3) facts.push(`軸${axis}番が3着内に入らなかった`);
          if (missed.length) facts.push(`相手に選んでいなかった3着内の馬: ${missed.join("・")}番`);
          if (axisTop3 && !missed.length) facts.push("3着内の馬は全て選んでいたが、買い目の組合せに無かった");
        }
        return {
          trial_id: trial.trial_id, race_key: trial.race_key, date_jst: trial.race_input.date_jst, track: trial.race_input.track,
          distance_m: trial.race_input.distance_m, going: trial.race_input.going, field_size: trial.race_input.horses.length,
          ai_model: trial.ai_model, arm_id: arm.arm_id, arm_status: arm.status, is_development: trial.is_development, settlement,
          exclusion_bucket: exclusion?.bucket ?? null, bought: arm.bets.length > 0, axis_top3: axisTop3,
          partner_found: scored ? others.filter((n) => picks.includes(n)).length : null, partner_total: scored ? others.length : null,
          hit, stake_yen: scored ? money.reduce((n, m) => n + m.amount, 0) : 0,
          refund_yen: money.reduce((n, m) => n + m.refund, 0), payout_yen: money.reduce((n, m) => n + m.payout, 0),
          miss_facts: facts, miss_category: trial.classifications.filter((c) => c.arm_id === arm.arm_id).at(-1)?.category ?? null,
        };
      };
      return { row, settlement, result_source: core ? "core" : own ? own.source : null };
    };
  }

  async view(trial: RuleTrial, build: Awaited<ReturnType<RuleTrialStore["rowBuilder"]>>) {
    const b = await build(trial);
    return { trial, settlement: b.settlement, result_source: b.result_source, rows: trial.arms.map(b.row) };
  }

  /** 外れの分類。根拠の無い分類は判定材料不足として残し、前の分類も消さない。 */
  async classify(input: Row, ctx: Context) {
    const trial = await this.load(text(input.trial_id));
    const armId = text(input.arm_id);
    const requested = text(input.category) as MissCategory;
    if (!(requested in MISS_CATEGORY_LABELS)) throw new DomainError("分類はpredictable・improvable・accident・insufficientです");
    const judge = input.judge === "ai" ? "ai" : input.judge === "human" ? "human" : null;
    if (!judge || !text(input.judged_by)) throw new DomainError("判定者（judge・judged_by）が必要です");
    const { rows } = await this.view(trial, await this.rowBuilder(ctx.repo));
    const row = rows.find((r) => r.arm_id === armId);
    if (!row) throw new DomainError("比較予想の枠が見つかりません", 404);
    if (!row.bought || row.hit !== false) throw new DomainError("結果が確定した外れだけを分類できます", 409);
    const evidence = (Array.isArray(input.evidence) ? input.evidence : []).map(text).filter(Boolean).slice(0, 10).map((e) => e.slice(0, 500));
    trial.classifications.push({
      arm_id: armId, category: evidence.length ? requested : "insufficient", requested_category: requested,
      evidence, judge, judged_by: text(input.judged_by).slice(0, 80), at: ctx.now,
    });
    await this.save(trial);
    return trial.classifications.at(-1)!;
  }

  async report(filter: { from?: string; to?: string; track?: string }, repo?: Repository) {
    const build = await this.rowBuilder(repo);
    const rows: RuleTrialRow[] = [], reference: RuleTrialRow[] = [];
    for (const trial of await this.trials(filter)) {
      const b = await build(trial);
      rows.push(...trial.arms.map(b.row));
      const odds = ((await this.storage.get<MarketReference[]>(marketKey(trial.trial_id))) ?? []);
      const known = odds.filter((o) => o.odds !== null).sort((x, y) => x.odds! - y.odds!);
      const usable = known.length === odds.length && known.length >= 3 && known[2].odds !== known[3]?.odds;
      const top = known.slice(0, 3).map((o) => o.horse_number);
      reference.push(b.row({
        ...trial.arms[0], arm_id: "reference-popularity3", status: usable ? "completed" : "insufficient", axis: top.slice(0, 1), partners: top.slice(1),
        bets: usable ? [{ ticket_type: "trio", selections: [...top].sort((x, y) => x - y), amount_yen: RULE_TRIAL_BUDGET_YEN, reason: "参考" }] : [],
      }));
    }
    return {
      report: buildRuleTrialReport(rows), rows,
      /** 結果が出た後の参考値。予想・モデル選別には使わない。 */
      reference_popularity3: summarizeArm("reference-popularity3", reference.filter((r) => !r.is_development)),
    };
  }

  /** 該当しないパスは null。 */
  async route(request: Request, body: () => Promise<Record<string, unknown>>, ctx: Context): Promise<Response | null> {
    const url = new URL(request.url), method = request.method;
    const path = url.pathname.replace("/api/prediction-desk", "");
    const q = (k: string) => url.searchParams.get(k)?.trim() || undefined;
    if (path === "/rule-models" && method === "GET")
      return json({
        models: this.registry.models.map((m) => ({
          ...m, status: this.registry.events.filter((e) => e.model_id === m.id && e.version === m.version).at(-1)?.to ?? null,
          history: this.registry.events.filter((e) => e.model_id === m.id && e.version === m.version),
        })),
      });
    if (path === "/rule-models/select" && method === "POST") {
      const input = await body();
      return json(selectRuleModels(normalizeRaceInput(input.race_input ?? input), this.registry));
    }
    if (path === "/rule-trials" && method === "GET") {
      const build = await this.rowBuilder(ctx.repo);
      const key = q("race_key"), date = q("date");
      if (key) {
        const [day, track, no] = key.split("|");
        const trial = await this.storage.get<RuleTrial>(trialKey(`${day}|${normalizeTrackName(track)}|${no}`));
        return json({ trials: trial ? [await this.view(trial, build)] : [] });
      }
      if (!date) throw new DomainError("race_key か date が必要です");
      return json({ trials: await Promise.all((await this.trials({ from: date, to: date })).map((t) => this.view(t, build))) });
    }
    if (path === "/rule-trials" && method === "POST") {
      const input = await body();
      const r = await this.enroll(input.race_input ?? input, ctx, text(input.ai_model));
      return json(r, r.status === "registered" ? 201 : 200);
    }
    if (path === "/rule-trials/prompt" && method === "GET") {
      const prompt = await this.storage.get<string>(promptKey(q("trial_id") ?? "", q("arm_id") ?? ""));
      if (prompt === undefined) throw new DomainError("指示文が見つかりません", 404);
      return json({ prompt });
    }
    if (path === "/rule-trials/report" && method === "GET")
      return json(await this.report({ from: q("from"), to: q("to"), track: q("track") }, ctx.repo));
    if (method === "POST") {
      if (path === "/rule-trials/complete") return json(await this.complete((await body()) as Row, ctx.now));
      if (path === "/rule-trials/fail") return json(await this.fail((await body()) as Row, ctx.now));
      if (path === "/rule-trials/result") return json(await this.recordResult((await body()) as Row, ctx.now), 201);
      if (path === "/rule-trials/classify") return json(await this.classify((await body()) as Row, ctx), 201);
    }
    return null;
  }
}
