/**
 * ルールモデルの比較予想（通常予想とは別枠）の純粋な部分: オッズを除いた入力、指示文、
 * 買い目の検査、機械買いの基準、集計。I/Oも時計も使わない。
 */
import type { Forecast } from "./forecast-contract";
import {
  buildPredictionDeskPrompt,
  canProposeModelWeightUpdate,
  evaluatePredictionChecklist,
  parsePredictionDeskOutput,
  type LearningExclusionResult,
  type PredictionDeskHorseInput,
  type PredictionDeskOutput,
  type PredictionDeskRaceInput,
} from "./prediction-desk";
import type { RuleModelRef } from "./rule-models";

/** 全ての比較予想で同じ仮想予算を使う。見送りは0円。 */
export const RULE_TRIAL_BUDGET_YEN = 600;
export const RULE_TRIAL_MAX_TICKETS = 6;
export const BASELINE_ARM_ID = "baseline";
export const MECHANICAL_ARM_ID = "mechanical-index3";

export type RuleTrialArmStatus = "queued" | "running" | "completed" | "failed" | "late" | "insufficient";
export interface RuleTrialBet {
  ticket_type: "trio";
  selections: number[];
  amount_yen: number;
  reason: string;
}
export interface RuleTrialArm {
  arm_id: string;
  kind: "common" | "rule_model" | "mechanical";
  label: string;
  rule_model: RuleModelRef | null;
  forecaster_id: string | null;
  status: RuleTrialArmStatus;
  claims: number;
  started_at: string | null;
  completed_at: string | null;
  selected_model: string | null;
  common_rules_sha256: string | null;
  system_prompt_sha256: string | null;
  prompt_sha256: string | null;
  output: PredictionDeskOutput | null;
  bets: RuleTrialBet[];
  /** 評価の高い順。先頭が軸。 */
  axis: number[];
  partners: number[];
  forecast: Forecast | null;
  forecast_errors: string[];
  error: string | null;
}

export type MissCategory = "predictable" | "improvable" | "accident" | "insufficient";
export const MISS_CATEGORY_LABELS: Record<MissCategory, string> = {
  predictable: "予想可能",
  improvable: "改善可能",
  accident: "アクシデント",
  insufficient: "判定材料不足",
};
export interface MissClassification {
  arm_id: string;
  category: MissCategory;
  requested_category: MissCategory;
  evidence: string[];
  judge: "human" | "ai";
  judged_by: string;
  at: string;
}

export interface RuleTrial {
  schema_version: "rule-trial-v1";
  trial_id: string;
  race_key: string;
  race_id: string | null;
  created_at: string;
  scheduled_start_at: string;
  ai_model: string;
  /** 全armに同じものを渡す。登録後は変えない。 */
  race_input: PredictionDeskRaceInput;
  facts: string[];
  removed_market_text: string[];
  input_sha256: string;
  is_development: boolean;
  arms: RuleTrialArm[];
  classifications: MissClassification[];
  real_money: false;
}

/* ---------------- オッズなしの入力 ---------------- */

const POPULARITY_TOKEN = /[（(]?\s*(?:単勝\s*)?\d{1,2}\s*番?人気\s*[)）]?/gu;
const MARKET_TEXT = /人気|オッズ|単勝|複勝|支持率|払戻|配当|\d\s*倍|odds|popular/iu;

/** 「3番人気」のような語だけなら語を消し、それでも市場情報が残る区切りは丸ごと落とす。 */
export function stripMarketText(text: string | null): { text: string | null; removed: string[] } {
  if (!text || !MARKET_TEXT.test(text)) return { text, removed: [] };
  const removed: string[] = [];
  const parts = text.split(/(\s\/\s|[。\n；;、])/u);
  let out = "";
  for (let i = 0; i < parts.length; i += 2) {
    const original = parts[i] ?? "", separator = parts[i + 1] ?? "";
    let kept = original;
    if (MARKET_TEXT.test(kept)) {
      kept = kept.replace(POPULARITY_TOKEN, " ").replace(/\s{2,}/gu, " ").trim();
      removed.push(original.trim());
      // 「1番人気が飛ぶ」のように人気が主語・目的語の文は、語だけ消すと意味が壊れるので丸ごと落とす。
      if (MARKET_TEXT.test(kept) || /人気\s*[がはをにもので]/u.test(original)) kept = "";
    }
    if (kept.trim()) out += kept + separator;
  }
  const cleaned = out.replace(/(?:\s\/\s|[；;、\s])+$/u, "").trim();
  return { text: cleaned || null, removed };
}

const HORSE_TEXT = ["recent_runs", "aptitude", "running_style", "experience_note", "distance_record"] as const;

export function toOddsFreeRaceInput(input: PredictionDeskRaceInput): { raceInput: PredictionDeskRaceInput; removed: string[] } {
  const removed: string[] = [];
  const strip = (label: string, value: string | null) => {
    const r = stripMarketText(value);
    removed.push(...r.removed.map((t) => `${label}: ${t}`));
    return r.text;
  };
  const horses: PredictionDeskHorseInput[] = input.horses.map((h) => {
    const next: PredictionDeskHorseInput = { ...h, odds: null };
    const unconfirmed = new Set(h.unconfirmed_fields.filter((f) => f !== "odds"));
    for (const key of HORSE_TEXT) {
      next[key] = strip(`${h.horse_number}番 ${key}`, h[key]);
      if (h[key] && !next[key]) unconfirmed.add(key);
    }
    next.unconfirmed_fields = [...unconfirmed].filter((f) => !MARKET_TEXT.test(f));
    return next;
  });
  return {
    raceInput: {
      ...input,
      trends: strip("trends", input.trends),
      pace_note: strip("pace_note", input.pace_note),
      unconfirmed_notes: input.unconfirmed_notes.filter((n) => !MARKET_TEXT.test(n)),
      horses,
    },
    removed,
  };
}

/* ---------------- 指示文と出力検査 ---------------- */

export function buildRuleTrialPrompt(params: {
  rulesMarkdown: string;
  systemPromptMarkdown: string;
  raceInput: PredictionDeskRaceInput;
  facts: string[];
  forecastInstruction: string;
}): string {
  return buildPredictionDeskPrompt({
    rulesMarkdown: params.rulesMarkdown,
    systemPromptMarkdown: params.systemPromptMarkdown,
    raceInput: params.raceInput,
    oddsFree: true,
    extraSections: [
      ["# 保存済み記録から確認した事実", ...(params.facts.length ? params.facts.map((f) => `- ${f}`) : ["- 未確認"])].join("\n"),
      [
        "# 比較予想の条件（ここまでの指示と食い違うときはこちらを優先）",
        "- オッズと人気は渡していない。推測も検索もしない。オッズ確認の手順は飛ばし、rationale にも書かない。odds_reviewed_last は true のままでよい。",
        "- 外部検索やツールは使わず、この文面の情報だけで判断する。",
        `- 買い目は三連複（trio）だけ。最大${RULE_TRIAL_MAX_TICKETS}点、同じ組合せは不可、合計はちょうど${RULE_TRIAL_BUDGET_YEN}円（100円単位）。`,
        "- 根拠が足りなければ見送り（bets を空配列）にする。見送る場合も axis・partners は評価順に出す。",
        "- 出力JSONの最上位に、次の forecast も加える。",
        params.forecastInstruction.trim(),
      ].join("\n"),
    ],
  });
}

/** 条件に合わない買い目は直さずに失敗として扱う。 */
export function parseRuleTrialOutput(raw: unknown, raceInput: PredictionDeskRaceInput): {
  output: PredictionDeskOutput; bets: RuleTrialBet[]; axis: number[]; partners: number[];
} {
  const output = parsePredictionDeskOutput(raw, raceInput, evaluatePredictionChecklist(raceInput, { oddsFree: true }));
  const { bets } = output;
  if (bets.some((b) => b.ticket_type !== "trio")) throw new Error("比較予想の買い目は三連複だけです");
  if (bets.length > RULE_TRIAL_MAX_TICKETS) throw new Error(`比較予想は最大${RULE_TRIAL_MAX_TICKETS}点です（${bets.length}点）`);
  if (new Set(bets.map((b) => b.selections.join("-"))).size !== bets.length) throw new Error("買い目が重複しています");
  const total = bets.reduce((n, b) => n + b.suggested_amount_yen, 0);
  if (bets.length && total !== RULE_TRIAL_BUDGET_YEN) throw new Error(`買い目の合計は${RULE_TRIAL_BUDGET_YEN}円です（${total}円）`);
  const axis = [...new Set(output.axis.map((p) => p.horse_number))];
  const partners = [...new Set([...output.partners, ...output.longshots].map((p) => p.horse_number))].filter((n) => !axis.includes(n));
  return {
    output, axis, partners,
    bets: bets.map((b) => ({ ticket_type: "trio", selections: b.selections, amount_yen: b.suggested_amount_yen, reason: b.reason })),
  };
}

/** 指数上位3頭の三連複1点。指数が欠けるか3位が同点なら、推測せず判定材料不足にする。 */
export function mechanicalIndexTop3(input: PredictionDeskRaceInput):
  | { ok: true; ranked: number[]; bet: RuleTrialBet }
  | { ok: false; reason: string } {
  const missing = input.horses.filter((h) => h.index_score === null).length;
  if (missing) return { ok: false, reason: `指数が${missing}/${input.horses.length}頭で未確認` };
  if (input.horses.length < 3) return { ok: false, reason: "出走馬が3頭未満" };
  const sorted = [...input.horses].sort((a, b) => b.index_score! - a.index_score! || a.horse_number - b.horse_number);
  if (sorted[3] && sorted[2].index_score === sorted[3].index_score) return { ok: false, reason: "指数3位が同点" };
  if (sorted[0].index_score === sorted[1].index_score) return { ok: false, reason: "指数1位が同点" };
  const ranked = sorted.slice(0, 3).map((h) => h.horse_number);
  return {
    ok: true, ranked,
    bet: { ticket_type: "trio", selections: [...ranked].sort((a, b) => a - b), amount_yen: RULE_TRIAL_BUDGET_YEN, reason: "指数上位3頭の三連複1点（機械買いの基準）" },
  };
}

/* ---------------- 採点と集計 ---------------- */

/** 着順グループ（同着は同じグループ）から、3着以内の馬番を返す。 */
export function top3Horses(finishOrder: unknown): number[] {
  const out: number[] = [];
  let rank = 1;
  for (const group of Array.isArray(finishOrder) ? finishOrder : []) {
    const tied = (Array.isArray(group) ? group : [group]).map(Number).filter(Number.isInteger);
    if (rank > 3) break;
    out.push(...tied);
    rank += tied.length;
  }
  return out;
}

export interface RuleTrialRow {
  trial_id: string;
  race_key: string;
  date_jst: string;
  track: string;
  distance_m: number | null;
  going: string | null;
  field_size: number;
  ai_model: string;
  arm_id: string;
  arm_status: RuleTrialArmStatus;
  is_development: boolean;
  settlement: "pending" | "settled" | "cancelled";
  exclusion_bucket: LearningExclusionResult["bucket"] | null;
  bought: boolean;
  /** 軸が取消なら null。 */
  axis_top3: boolean | null;
  partner_found: number | null;
  partner_total: number | null;
  hit: boolean | null;
  stake_yen: number;
  refund_yen: number;
  payout_yen: number;
  miss_facts: string[];
  miss_category: MissCategory | null;
}

export interface RuleTrialSummary {
  arm_id: string;
  races_registered: number;
  completed: number;
  failed: number;
  late: number;
  insufficient: number;
  waiting: number;
  result_pending: number;
  cancelled: number;
  /** 予想が完了し結果も確定した数。以下の率の母数。 */
  n: number;
  axis_top3: { hits: number; n: number; rate: number | null };
  partner: { found: number; total: number; rate: number | null };
  skipped: { count: number; n: number; rate: number | null };
  hit_per_race: { hits: number; n: number; rate: number | null };
  hit_per_bought: { hits: number; n: number; rate: number | null };
  stake_yen: number;
  refund_yen: number;
  payout_yen: number;
  /** 払戻 ÷（購入 − 返還）。 */
  roi: number | null;
  misses: Record<MissCategory | "unclassified", number>;
}

const rate = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10_000) / 10_000 : null);
const isScored = (r: RuleTrialRow) => r.arm_status === "completed" && r.settlement === "settled";

export function summarizeArm(armId: string, all: RuleTrialRow[]): RuleTrialSummary {
  const rows = all.filter((r) => r.arm_id === armId);
  const by = (s: RuleTrialArmStatus) => rows.filter((r) => r.arm_status === s).length;
  const scored = rows.filter(isScored);
  const axis = scored.filter((r) => r.axis_top3 !== null);
  const bought = scored.filter((r) => r.bought);
  const hits = bought.filter((r) => r.hit).length;
  const sum = (f: (r: RuleTrialRow) => number) => scored.reduce((n, r) => n + f(r), 0);
  const stake = sum((r) => r.stake_yen), refund = sum((r) => r.refund_yen), payout = sum((r) => r.payout_yen);
  const found = sum((r) => r.partner_found ?? 0), total = sum((r) => r.partner_total ?? 0);
  const axisHits = axis.filter((r) => r.axis_top3).length;
  const misses: RuleTrialSummary["misses"] = { predictable: 0, improvable: 0, accident: 0, insufficient: 0, unclassified: 0 };
  for (const r of bought) if (!r.hit) misses[r.miss_category ?? "unclassified"]++;
  return {
    arm_id: armId,
    races_registered: rows.length,
    completed: by("completed"), failed: by("failed"), late: by("late"), insufficient: by("insufficient"),
    waiting: by("queued") + by("running"),
    result_pending: rows.filter((r) => r.arm_status === "completed" && r.settlement === "pending").length,
    cancelled: rows.filter((r) => r.settlement === "cancelled").length,
    n: scored.length,
    axis_top3: { hits: axisHits, n: axis.length, rate: rate(axisHits, axis.length) },
    partner: { found, total, rate: rate(found, total) },
    skipped: { count: scored.length - bought.length, n: scored.length, rate: rate(scored.length - bought.length, scored.length) },
    hit_per_race: { hits, n: scored.length, rate: rate(hits, scored.length) },
    hit_per_bought: { hits, n: bought.length, rate: rate(hits, bought.length) },
    stake_yen: stake, refund_yen: refund, payout_yen: payout, roi: rate(payout, stake - refund),
    misses,
  };
}

export const fieldSizeBand = (n: number) => (n <= 8 ? "8頭以下" : n === 9 ? "9頭" : "10頭以上");

export interface RuleTrialPairing {
  model_arm_id: string;
  versus_arm_id: string;
  /** 両方が完了し、結果も確定したレースだけ。 */
  n: number;
  axis_both: number;
  axis_model_only: number;
  axis_versus_only: number;
  axis_neither: number;
  model: RuleTrialSummary;
  versus: RuleTrialSummary;
}

export interface RuleTrialReport {
  scope: { races: number; from: string | null; to: string | null; development_races_excluded: number };
  overall: RuleTrialSummary[];
  learning_domain: RuleTrialSummary[];
  final_races: RuleTrialSummary[];
  high_payout_races: RuleTrialSummary[];
  by_condition: { condition: "競馬場" | "距離" | "馬場" | "頭数"; value: string; summaries: RuleTrialSummary[] }[];
  paired: RuleTrialPairing[];
  adoption_gate: { model_arm_id: string; forward_races: number; required: number; reasons: string[] }[];
  note: string;
}

export function pairRows(rows: RuleTrialRow[], a: string, b: string): [RuleTrialRow, RuleTrialRow][] {
  const other = new Map(rows.filter((r) => r.arm_id === b && isScored(r)).map((r) => [r.trial_id, r]));
  return rows.filter((r) => r.arm_id === a && isScored(r) && other.has(r.trial_id)).map((r) => [r, other.get(r.trial_id)!]);
}

/** 除外対象も overall から消さない。学習域・ファイナル・高配当は別の集計として並べる。 */
export function buildRuleTrialReport(allRows: RuleTrialRow[]): RuleTrialReport {
  const rows = allRows.filter((r) => !r.is_development);
  const armIds = [...new Set(rows.map((r) => r.arm_id))].sort();
  const modelArms = armIds.filter((id) => id !== BASELINE_ARM_ID && id !== MECHANICAL_ARM_ID);
  const summaries = (subset: RuleTrialRow[]) => armIds.filter((id) => subset.some((r) => r.arm_id === id)).map((id) => summarizeArm(id, subset));
  const dates = rows.map((r) => r.date_jst).sort();
  const conditions: [RuleTrialReport["by_condition"][number]["condition"], (r: RuleTrialRow) => string][] = [
    ["競馬場", (r) => r.track],
    ["距離", (r) => (r.distance_m === null ? "未確認" : `${r.distance_m}m`)],
    ["馬場", (r) => r.going ?? "未確認"],
    ["頭数", (r) => fieldSizeBand(r.field_size)],
  ];
  return {
    scope: {
      races: new Set(rows.map((r) => r.trial_id)).size, from: dates[0] ?? null, to: dates.at(-1) ?? null,
      development_races_excluded: new Set(allRows.filter((r) => r.is_development).map((r) => r.trial_id)).size,
    },
    overall: summaries(rows),
    learning_domain: summaries(rows.filter((r) => r.exclusion_bucket === "normal")),
    final_races: summaries(rows.filter((r) => r.exclusion_bucket === "final_race")),
    high_payout_races: summaries(rows.filter((r) => r.exclusion_bucket === "high_payout_outlier")),
    by_condition: conditions.flatMap(([condition, key]) =>
      [...new Set(rows.map(key))].sort().map((value) => ({ condition, value, summaries: summaries(rows.filter((r) => key(r) === value)) }))),
    paired: modelArms.flatMap((model) => [BASELINE_ARM_ID, MECHANICAL_ARM_ID].map((versus) => {
      const pairs = pairRows(rows, model, versus);
      const count = (m: boolean, v: boolean) => pairs.filter(([a, b]) => a.axis_top3 === m && b.axis_top3 === v).length;
      return {
        model_arm_id: model, versus_arm_id: versus, n: pairs.length,
        axis_both: count(true, true), axis_model_only: count(true, false), axis_versus_only: count(false, true), axis_neither: count(false, false),
        model: summarizeArm(model, pairs.map(([a]) => a)), versus: summarizeArm(versus, pairs.map(([, b]) => b)),
      };
    })),
    adoption_gate: modelArms.map((id) => {
      const n = pairRows(rows, id, BASELINE_ARM_ID).length;
      const gate = canProposeModelWeightUpdate({ unused_race_count: n, human_approved: false });
      return { model_arm_id: id, forward_races: n, required: gate.required_unused_races, reasons: gate.reasons };
    }),
    note: "30レースは採用を相談できる最低数で、優位性の証明ではない。300レース未満では優位と断定しない（forecast-evalの基準）。状態は自動では変わらない。",
  };
}
