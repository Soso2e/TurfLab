// Horse Ticket Optimizer — 研究・買い目選択最適化モジュール (odds-free / virtual only)
//
// 厳守事項:
// - オッズ・人気を能力評価、着順予測、買い目選別、見送り判定に使用しない。
// - 払戻情報は事後の回収率評価にのみ使用する。
// - 実資金購入・自動投票・損失追跡による増額(マーチンゲール等)を実装しない。
// - 既存モデルの固定6項目重みは自動変更しない。
// - 有馬記念・佐賀6R(2026-12-27)の既知事例は独立検証の母集団から除外する。

export const TICKET_OPTIMIZER_VERSION = "hto-v1";
export const TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN = 11_000;
export const UNIT_STAKE_YEN = 100;

export const STRATEGY_IDS = [
  "axis1",
  "axis2",
  "box",
  "formation",
  "core_focus",
  "pace_spread",
  "combo_prob",
] as const;

export type TicketStrategyId = (typeof STRATEGY_IDS)[number];

export const STRATEGY_LABELS: Record<TicketStrategyId, string> = {
  axis1: "1軸流し",
  axis2: "2軸流し",
  box: "BOX",
  formation: "フォーメーション",
  core_focus: "本線集中",
  pace_spread: "展開分散",
  combo_prob: "組合せ確率順",
};

export const JOINT_MODEL_IDS = [
  "harville",
  "henery_discount",
  "pace_correlated",
] as const;

export type JointModelId = (typeof JOINT_MODEL_IDS)[number];

export const JOINT_MODEL_LABELS: Record<JointModelId, string> = {
  harville: "Harville (独立順位)",
  henery_discount: "Henery/Stern割引 (2・3着補正)",
  pace_correlated: "展開相関モデル (脚質・展開補正)",
};

export interface SafetyFlags {
  real_money: false;
  auto_weight_update: false;
  uses_odds: false;
  uses_popularity: false;
  martingale_allowed: false;
}

export const SAFETY_FLAGS: SafetyFlags = {
  real_money: false,
  auto_weight_update: false,
  uses_odds: false,
  uses_popularity: false,
  martingale_allowed: false,
};

/** 事前予測のみから渡す1頭分の特徴量（オッズ・人気フィールドを持たない）。 */
export interface OptimizerHorse {
  horse_number: number;
  /** 固定6項目評価などの事前総合スコア (0〜100想定)。 */
  score: number;
  /** 任意の固定6項目内訳（能力差・適性・展開分散の診断に使用）。 */
  components?: {
    ability?: number;
    course?: number;
    pace?: number;
    going?: number;
    draw_weight?: number;
    horse_jockey_course?: number;
  };
  /** 任意の脚質ラベル（逃げ・先行・差し・追込など）。 */
  running_style?: "front" | "stalker" | "closer" | "deep" | "unknown";
  /** 任意の上限評価（PR #212 互換）。 */
  ability_ceiling?: "high" | "medium" | "low" | "unknown";
  /** 任意の安定性評価（PR #212 互換）。 */
  consistency?: "high" | "medium" | "low" | "unknown";
}

export interface OptimizerRaceMeta {
  race_id: string;
  date_jst: string;
  track?: string | null;
  race_no?: number | null;
  race_name?: string | null;
  is_final_race?: boolean;
  /** 独立検証から除外すべき既知設計ケース（有馬記念・佐賀6R等）。 */
  is_known_design_case?: boolean;
}

export interface TrioTicket {
  selections: [number, number, number];
  key: string;
  probability: number;
}

export interface JointModelConfig {
  id: JointModelId;
  /** Softmax 温度（小さいほど上位に集中）。 */
  temperature: number;
  /** 2着・3着の Henery/Stern 割引指数。1.0 = Harville。 */
  discount: [number, number];
  /** 展開相関の強さ（0 = 無効）。pace_correlated 時のみ使用。 */
  pace_correlation: number;
}

export const DEFAULT_JOINT_MODELS: Record<JointModelId, JointModelConfig> = {
  harville: {
    id: "harville",
    temperature: 7.0,
    discount: [1.0, 1.0],
    pace_correlation: 0,
  },
  henery_discount: {
    id: "henery_discount",
    temperature: 7.0,
    discount: [0.81, 0.69],
    pace_correlation: 0,
  },
  pace_correlated: {
    id: "pace_correlated",
    temperature: 7.0,
    discount: [0.85, 0.72],
    pace_correlation: 0.14,
  },
};

export interface RaceDiagnostics {
  horse_count: number;
  axis_horse: number;
  axis_win_prob: number;
  axis_top3_prob: number;
  top3_prob_mass: number;
  gap_1_2: number;
  gap_2_3: number;
  gap_3_4: number;
  pace_uncertainty: number;
  aptitude_spread: number;
  model_agreement: number;
  entropy_normalized: number;
  recommended_band: "focus_1_3" | "standard_4_6" | "spread_7_10" | "skip";
  recommended_max_tickets: number;
  skip_recommended: boolean;
  reasons: string[];
}

export interface TicketSelectionResult {
  version: string;
  strategy: TicketStrategyId;
  model_id: JointModelId;
  max_tickets: number;
  tickets: TrioTicket[];
  covered_probability: number;
  baseline_comparison_count: number;
  safety: SafetyFlags;
}

export interface SettledRaceOutcome {
  race: OptimizerRaceMeta;
  /** 確定上位3頭（馬番、着順不同でも正規化して判定）。 */
  actual_top3: number[];
  /** 確定三連複払戻（100円あたり）。払戻データがない場合は null。 */
  trio_payout_per_100_yen: number | null;
  /** 事前予測での軸馬（1位馬）。軸飛び集計用。 */
  predicted_axis: number;
}

export interface StrategyEvaluationMetrics {
  strategy: TicketStrategyId;
  model_id: JointModelId;
  target_tickets: number;
  total_races: number;
  played_races: number;
  skipped_races: number;
  coverage_rate: number;
  hit_count: number;
  hit_rate: number;
  avg_tickets: number;
  total_stake_yen: number;
  total_payout_yen: number;
  payout_races: number;
  roi: number | null;
  max_drawdown_yen: number;
  max_losing_streak: number;
  top1_payout_yen: number;
  top1_payout_share: number | null;
  roi_excl_top1: number | null;
  axis_hit_races: number;
  axis_fail_races: number;
  axis_fail_hit_rate: number | null;
  safety: SafetyFlags;
}

export interface OptimizerSnapshotStrategyRow {
  strategy: TicketStrategyId;
  label: string;
  tickets: number;
  model_id: JointModelId;
  dataset: "exchange_actual" | "nar_archive";
  total_races: number;
  played_races: number;
  coverage_rate: number;
  hit_count: number;
  hit_rate: number;
  avg_tickets: number;
  total_stake_yen: number;
  total_payout_yen: number | null;
  roi: number | null;
  roi_excl_top1: number | null;
  top1_payout_share: number | null;
  max_drawdown_yen: number | null;
  max_losing_streak: number;
  delta_hit_rate_vs_baseline: number;
  delta_roi_vs_baseline: number | null;
}

export interface OptimizerCalibrationRow {
  model_id: JointModelId;
  label: string;
  dataset: "exchange_actual" | "nar_archive";
  races: number;
  trio_log_loss: number;
  top3_brier: number;
  top1_hit_rate: number;
  top3_exact_rate: number;
  mean_top1_prob: number;
}

export interface OptimizerSnapshot {
  version: string;
  generated_at: string;
  safety: SafetyFlags;
  exclusions: {
    arima_2026_12_27_excluded: boolean;
    saga_6r_2026_12_27_excluded: boolean;
    excluded_design_cases: string[];
    final_races_separated: number;
    high_payout_outliers_separated: number;
  };
  datasets: {
    exchange_actual: {
      races_total: number;
      races_normal: number;
      races_final: number;
      races_high_payout: number;
      date_range: [string, string] | null;
      has_trio_payouts: boolean;
    };
    nar_archive?: {
      races_total: number;
      date_range: [string, string] | null;
      has_trio_payouts: boolean;
    };
  };
  baseline: {
    strategy: TicketStrategyId;
    tickets: number;
    model_id: JointModelId;
    note: string;
  };
  strategies: OptimizerSnapshotStrategyRow[];
  calibration: OptimizerCalibrationRow[];
  skip_rules: Array<{
    rule_id: string;
    label: string;
    played_races: number;
    total_races: number;
    coverage_rate: number;
    hit_rate: number;
    roi: number | null;
    avg_tickets: number;
  }>;
  findings: string[];
}

export function normalizeTrio(nums: number[]): [number, number, number] {
  if (nums.length !== 3) throw new Error("三連複は3頭が必要です");
  const sorted = [...nums].map(Number).sort((a, b) => a - b);
  if (new Set(sorted).size !== 3 || sorted.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new Error(`不正な三連複組合せです: ${nums.join("-")}`);
  }
  return [sorted[0], sorted[1], sorted[2]];
}

export function trioKey(nums: number[]): string {
  return normalizeTrio(nums).join("-");
}

const round = (v: number, digits = 6) => Math.round(v * 10 ** digits) / 10 ** digits;

/** 開発用既知事例（有馬記念・佐賀6R 2026-12-27）を独立検証から除外する。 */
export function isKnownDesignCase(meta: OptimizerRaceMeta): boolean {
  if (meta.is_known_design_case) return true;
  const date = meta.date_jst ?? "";
  const track = meta.track ?? "";
  const name = meta.race_name ?? "";
  const raceNo = meta.race_no ?? null;
  if (date === "2026-12-27") {
    if (/有馬記念/.test(name)) return true;
    if (track.includes("佐賀") && raceNo === 6) return true;
    if (meta.race_id.includes("saga") && raceNo === 6) return true;
  }
  return false;
}

export function classifyRaceExclusion(
  meta: OptimizerRaceMeta,
  trioPayoutPer100Yen: number | null,
): "design_case" | "final_race" | "high_payout_outlier" | "normal" {
  if (isKnownDesignCase(meta)) return "design_case";
  if (meta.is_final_race || /ファイナル|最終/.test(meta.race_name ?? "")) return "final_race";
  if (
    trioPayoutPer100Yen !== null &&
    trioPayoutPer100Yen > TRIO_PAYOUT_EXCLUSION_THRESHOLD_YEN
  ) {
    return "high_payout_outlier";
  }
  return "normal";
}

function softmaxScores(horses: OptimizerHorse[], temperature: number): Map<number, number> {
  const safeTemp = Math.max(0.5, temperature);
  const maxScore = Math.max(...horses.map((h) => h.score));
  const exps = horses.map((h) => ({
    num: h.horse_number,
    val: Math.exp((h.score - maxScore) / safeTemp),
  }));
  const sum = exps.reduce((s, x) => s + x.val, 0) || 1;
  return new Map(exps.map((x) => [x.num, x.val / sum]));
}

function styleBucket(style?: OptimizerHorse["running_style"]): "early" | "late" | "unknown" {
  if (style === "front" || style === "stalker") return "early";
  if (style === "closer" || style === "deep") return "late";
  return "unknown";
}

/**
 * 3頭が同時に3着以内に入る確率（順不同・三連複）を推定する。
 * Harville / Henery-Stern割引 / 展開相関モデルを切り替え可能。
 */
export function estimateTrioProbabilities(
  horses: OptimizerHorse[],
  config: JointModelConfig = DEFAULT_JOINT_MODELS.harville,
): {
  win: Map<number, number>;
  top3: Map<number, number>;
  trios: TrioTicket[];
} {
  const win = softmaxScores(horses, config.temperature);
  const sorted = [...horses].sort((a, b) => b.score - a.score || a.horse_number - b.horse_number);
  const nums = sorted.map((h) => h.horse_number);
  const horseByNum = new Map(horses.map((h) => [h.horse_number, h]));
  const top3 = new Map<number, number>(nums.map((n) => [n, 0]));
  const trioMap = new Map<string, { selections: [number, number, number]; prob: number }>();

  if (nums.length < 3) {
    return { win, top3, trios: [] };
  }

  const [d2, d3] = config.discount;
  const second = new Map(nums.map((n) => [n, (win.get(n) ?? 0) ** d2]));
  const third = new Map(nums.map((n) => [n, (win.get(n) ?? 0) ** d3]));
  const sum2 = nums.reduce((s, n) => s + (second.get(n) ?? 0), 0);
  const sum3 = nums.reduce((s, n) => s + (third.get(n) ?? 0), 0);

  for (const a of nums) {
    const pa = win.get(a) ?? 0;
    const rest2 = sum2 - (second.get(a) ?? 0);
    if (rest2 <= 0) continue;
    for (const b of nums) {
      if (b === a) continue;
      const pab = (pa * (second.get(b) ?? 0)) / rest2;
      const rest3 = sum3 - (third.get(a) ?? 0) - (third.get(b) ?? 0);
      if (rest3 <= 0) continue;
      for (const c of nums) {
        if (c === a || c === b) continue;
        let prob = (pab * (third.get(c) ?? 0)) / rest3;
        if (config.pace_correlation !== 0) {
          // 同一脚質グループが揃う（前残り/差し決着）相関補正。
          // 事前脚質が unknown の馬には補正を掛けない。
          const groups = [a, b, c].map((n) => styleBucket(horseByNum.get(n)?.running_style));
          const known = groups.filter((g) => g !== "unknown");
          if (known.length === 3) {
            const allSame = known[0] === known[1] && known[1] === known[2];
            const multiplier = allSame ? 1 + config.pace_correlation : 1 - config.pace_correlation * 0.35;
            prob *= Math.max(0.2, multiplier);
          }
        }
        const norm = normalizeTrio([a, b, c]);
        const key = norm.join("-");
        const prev = trioMap.get(key);
        if (prev) prev.prob += prob;
        else trioMap.set(key, { selections: norm, prob });
      }
    }
  }

  // 確率総和を1.0に正規化
  let total = 0;
  for (const entry of trioMap.values()) total += entry.prob;
  if (total <= 0) total = 1;

  const trios: TrioTicket[] = [];
  for (const [key, entry] of trioMap.entries()) {
    const probability = entry.prob / total;
    trios.push({ selections: entry.selections, key, probability: round(probability, 8) });
    for (const n of entry.selections) {
      top3.set(n, (top3.get(n) ?? 0) + probability);
    }
  }
  trios.sort((a, b) => b.probability - a.probability || a.key.localeCompare(b.key));
  return { win, top3, trios };
}

function spearmanTopAgreement(a: number[], b: number[]): number {
  const k = Math.min(5, a.length, b.length);
  if (k <= 0) return 0;
  const setA = new Set(a.slice(0, k));
  let overlap = 0;
  for (const x of b.slice(0, k)) {
    if (setA.has(x)) overlap += 1;
  }
  return round(overlap / k, 4);
}

/**
 * 事前情報のみから必要点数・見送り推奨度を診断する。
 * オッズ・人気は一切参照しない。
 */
export function diagnoseRaceSelection(horses: OptimizerHorse[]): RaceDiagnostics {
  const sorted = [...horses].sort((a, b) => b.score - a.score || a.horse_number - b.horse_number);
  const harv = estimateTrioProbabilities(sorted, DEFAULT_JOINT_MODELS.harville);
  const henery = estimateTrioProbabilities(sorted, DEFAULT_JOINT_MODELS.henery_discount);

  const axis = sorted[0];
  const gap12 = sorted.length >= 2 ? sorted[0].score - sorted[1].score : 0;
  const gap23 = sorted.length >= 3 ? sorted[1].score - sorted[2].score : 0;
  const gap34 = sorted.length >= 4 ? sorted[2].score - sorted[3].score : 0;

  const winProbs = sorted.map((h) => harv.win.get(h.horse_number) ?? 0);
  const entropy = -winProbs.reduce((s, p) => (p > 0 ? s + p * Math.log(p) : s), 0);
  const maxEntropy = Math.log(Math.max(2, sorted.length));
  const entropyNorm = round(entropy / maxEntropy, 4);

  const paceScores = sorted
    .map((h) => h.components?.pace)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  let paceUncertainty = 0.5;
  if (paceScores.length >= 3) {
    const mean = paceScores.reduce((s, v) => s + v, 0) / paceScores.length;
    const variance = paceScores.reduce((s, v) => s + (v - mean) ** 2, 0) / paceScores.length;
    // 展開評価の差が小さいほど展開の有利不利が曖昧＝不確実性が高い
    paceUncertainty = round(Math.max(0, Math.min(1, 1 - Math.sqrt(variance) / 20)), 4);
  }

  const aptScores = sorted
    .map((h) => {
      const c = h.components;
      if (!c) return null;
      const vals = [c.course, c.going].filter((v): v is number => typeof v === "number");
      return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
    })
    .filter((v): v is number => v !== null);
  let aptitudeSpread = 0;
  if (aptScores.length >= 2) {
    const mean = aptScores.reduce((s, v) => s + v, 0) / aptScores.length;
    aptitudeSpread = round(
      Math.sqrt(aptScores.reduce((s, v) => s + (v - mean) ** 2, 0) / aptScores.length),
      4,
    );
  }

  const rankHarv = [...sorted]
    .sort((a, b) => (harv.top3.get(b.horse_number) ?? 0) - (harv.top3.get(a.horse_number) ?? 0))
    .map((h) => h.horse_number);
  const rankHenery = [...sorted]
    .sort((a, b) => (henery.top3.get(b.horse_number) ?? 0) - (henery.top3.get(a.horse_number) ?? 0))
    .map((h) => h.horse_number);
  const modelAgreement = spearmanTopAgreement(rankHarv, rankHenery);

  const axisWinProb = round(harv.win.get(axis.horse_number) ?? 0, 4);
  const axisTop3Prob = round(harv.top3.get(axis.horse_number) ?? 0, 4);
  const top3Mass = round(
    sorted.slice(0, 3).reduce((s, h) => s + (harv.win.get(h.horse_number) ?? 0), 0),
    4,
  );

  const reasons: string[] = [];
  let recommendedBand: RaceDiagnostics["recommended_band"] = "standard_4_6";
  let recommendedMaxTickets = 6;
  let skipRecommended = false;

  if (sorted.length < 4) {
    recommendedBand = "skip";
    recommendedMaxTickets = 0;
    skipRecommended = true;
    reasons.push("出走頭数不足");
  } else if (entropyNorm >= 0.94 && gap12 < 1.5) {
    recommendedBand = "skip";
    recommendedMaxTickets = 0;
    skipRecommended = true;
    reasons.push("能力分布がフラット（正規化エントロピー高・首位差小）のため見送り候補");
  } else if (axisTop3Prob >= 0.72 && gap12 >= 4.0 && gap34 >= 2.0) {
    recommendedBand = "focus_1_3";
    recommendedMaxTickets = 3;
    reasons.push("軸信頼度・上位差ともに高く少点数（1〜3点）候補");
  } else if (gap34 < 1.5 || entropyNorm >= 0.88) {
    recommendedBand = "spread_7_10";
    recommendedMaxTickets = 9;
    reasons.push("3〜4番手以降が拮抗しているため中点数分散候補");
  } else {
    recommendedBand = "standard_4_6";
    recommendedMaxTickets = 6;
    reasons.push("標準的な上位集中度（4〜6点基準）");
  }

  if (paceUncertainty >= 0.7) {
    reasons.push("展開評価の分散が小さく、展開不確実性が高い");
  }
  if (modelAgreement < 0.8) {
    reasons.push("独立順位モデルと割引補正モデルの上位一致度が低下");
  }

  return {
    horse_count: sorted.length,
    axis_horse: axis.horse_number,
    axis_win_prob: axisWinProb,
    axis_top3_prob: axisTop3Prob,
    top3_prob_mass: top3Mass,
    gap_1_2: round(gap12, 2),
    gap_2_3: round(gap23, 2),
    gap_3_4: round(gap34, 2),
    pace_uncertainty: paceUncertainty,
    aptitude_spread: aptitudeSpread,
    model_agreement: modelAgreement,
    entropy_normalized: entropyNorm,
    recommended_band: recommendedBand,
    recommended_max_tickets: recommendedMaxTickets,
    skip_recommended: skipRecommended,
    reasons,
  };
}

function makeTicketLookup(trios: TrioTicket[]): Map<string, TrioTicket> {
  return new Map(trios.map((t) => [t.key, t]));
}

function pushUnique(
  out: TrioTicket[],
  seen: Set<string>,
  lookup: Map<string, TrioTicket>,
  nums: number[],
  maxTickets: number,
): void {
  if (out.length >= maxTickets) return;
  const norm = normalizeTrio(nums);
  const key = norm.join("-");
  if (seen.has(key)) return;
  const entry = lookup.get(key);
  seen.add(key);
  out.push(entry ?? { selections: norm, key, probability: 0 });
}

/**
 * 同一の事前予測（horses + model）を固定し、指定戦略・最大点数で三連複組合せを生成する。
 */
export function selectTrioTickets(
  horses: OptimizerHorse[],
  strategy: TicketStrategyId,
  maxTickets: number,
  modelConfig: JointModelConfig = DEFAULT_JOINT_MODELS.harville,
): TicketSelectionResult {
  const capped = Math.max(1, Math.min(12, Math.floor(maxTickets)));
  const sorted = [...horses].sort((a, b) => b.score - a.score || a.horse_number - b.horse_number);
  const order = sorted.map((h) => h.horse_number);
  const est = estimateTrioProbabilities(sorted, modelConfig);
  const lookup = makeTicketLookup(est.trios);
  const out: TrioTicket[] = [];
  const seen = new Set<string>();

  if (order.length >= 3) {
    if (strategy === "combo_prob") {
      for (const t of est.trios) {
        if (out.length >= capped) break;
        out.push(t);
        seen.add(t.key);
      }
    } else if (strategy === "axis1") {
      const axis = order[0];
      const candidates: TrioTicket[] = [];
      for (let i = 1; i < order.length; i++) {
        for (let j = i + 1; j < order.length; j++) {
          const key = trioKey([axis, order[i], order[j]]);
          const t = lookup.get(key);
          if (t) candidates.push(t);
        }
      }
      // 事前スコア順の相手ペアを基本とし、同列時は確率順で上位を選択
      candidates.sort((a, b) => b.probability - a.probability || a.key.localeCompare(b.key));
      for (const t of candidates) {
        if (out.length >= capped) break;
        out.push(t);
        seen.add(t.key);
      }
    } else if (strategy === "axis2") {
      const [a1, a2] = order;
      for (let i = 2; i < order.length && out.length < capped; i++) {
        pushUnique(out, seen, lookup, [a1, a2, order[i]], capped);
      }
      // 2軸流しで頭数が足りない分は2・3着入れ替え組合せ(確率順)で補完しない＝純粋な2軸流しを維持
    } else if (strategy === "box") {
      const boxSize = capped === 1 ? 3 : capped < 10 ? 4 : 5;
      const top = order.slice(0, Math.min(boxSize, order.length));
      const boxCombos: TrioTicket[] = [];
      for (let i = 0; i < top.length; i++) {
        for (let j = i + 1; j < top.length; j++) {
          for (let k = j + 1; k < top.length; k++) {
            const key = trioKey([top[i], top[j], top[k]]);
            const t = lookup.get(key);
            if (t) boxCombos.push(t);
          }
        }
      }
      boxCombos.sort((a, b) => b.probability - a.probability || a.key.localeCompare(b.key));
      for (const t of boxCombos) {
        if (out.length >= capped) break;
        out.push(t);
        seen.add(t.key);
      }
    } else if (strategy === "formation") {
      // フォーメーション: 1列目=[1,2位], 2列目=[1,2,3位], 3列目=[2,3,4,5,6位]
      const col1 = order.slice(0, 2);
      const col2 = order.slice(0, 3);
      const col3 = order.slice(1, Math.min(7, order.length));
      const formMap = new Map<string, TrioTicket>();
      for (const a of col1) {
        for (const b of col2) {
          if (b === a) continue;
          for (const c of col3) {
            if (c === a || c === b) continue;
            const key = trioKey([a, b, c]);
            if (!formMap.has(key)) {
              const t = lookup.get(key);
              if (t) formMap.set(key, t);
            }
          }
        }
      }
      const formList = [...formMap.values()].sort(
        (a, b) => b.probability - a.probability || a.key.localeCompare(b.key),
      );
      for (const t of formList) {
        if (out.length >= capped) break;
        out.push(t);
        seen.add(t.key);
      }
    } else if (strategy === "core_focus") {
      // 本線集中: 本線(1-2-3)を必ず先頭にし、1-2-X、次に1-3-X、2-3-Xを優先
      pushUnique(out, seen, lookup, [order[0], order[1], order[2]], capped);
      for (let k = 3; k < order.length && out.length < capped; k++) {
        pushUnique(out, seen, lookup, [order[0], order[1], order[k]], capped);
      }
      for (let k = 3; k < order.length && out.length < capped; k++) {
        pushUnique(out, seen, lookup, [order[0], order[2], order[k]], capped);
      }
      for (let k = 3; k < order.length && out.length < capped; k++) {
        pushUnique(out, seen, lookup, [order[1], order[2], order[k]], capped);
      }
    } else if (strategy === "pace_spread") {
      // 展開分散: 総合上位本線 + 展開評価(pace)補正スコア上位の組合せを交互に配置
      const paceSorted = [...sorted]
        .sort((a, b) => {
          const sa = a.score + (a.components?.pace ?? 50) * 0.25;
          const sb = b.score + (b.components?.pace ?? 50) * 0.25;
          return sb - sa || a.horse_number - b.horse_number;
        })
        .map((h) => h.horse_number);
      const paceEst = estimateTrioProbabilities(
        sorted.map((h) => ({
          ...h,
          score: h.score + ((h.components?.pace ?? 50) - 50) * 0.25,
        })),
        modelConfig,
      );
      // 1枠ずつ通常確率順と展開重視確率順から重複なしで採用
      let idxA = 0;
      let idxB = 0;
      while (out.length < capped && (idxA < est.trios.length || idxB < paceEst.trios.length)) {
        while (idxA < est.trios.length && seen.has(est.trios[idxA].key)) idxA++;
        if (idxA < est.trios.length && out.length < capped) {
          const t = est.trios[idxA++];
          seen.add(t.key);
          out.push(t);
        }
        while (idxB < paceEst.trios.length && seen.has(paceEst.trios[idxB].key)) idxB++;
        if (idxB < paceEst.trios.length && out.length < capped) {
          const t = lookup.get(paceEst.trios[idxB].key) ?? paceEst.trios[idxB];
          idxB++;
          seen.add(t.key);
          out.push(t);
        }
      }
      // 未使用変数抑制のため利用
      void paceSorted;
    }
  }

  const coveredProbability = round(out.reduce((s, t) => s + t.probability, 0), 6);
  return {
    version: TICKET_OPTIMIZER_VERSION,
    strategy,
    model_id: modelConfig.id,
    max_tickets: capped,
    tickets: out,
    covered_probability: coveredProbability,
    baseline_comparison_count: 6,
    safety: SAFETY_FLAGS,
  };
}

/** 複数レースの仮想成績を統一指標で集計する（定額100円/点・増額なし）。 */
export function evaluateStrategyResults(
  entries: Array<{
    outcome: SettledRaceOutcome;
    selection: TicketSelectionResult | null;
  }>,
  meta: {
    strategy: TicketStrategyId;
    model_id: JointModelId;
    target_tickets: number;
  },
): StrategyEvaluationMetrics {
  const totalRaces = entries.length;
  let playedRaces = 0;
  let hitCount = 0;
  let totalTickets = 0;
  let totalStake = 0;
  let totalPayout = 0;
  let payoutRaces = 0;
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  let currentLosing = 0;
  let maxLosing = 0;
  let top1Payout = 0;
  let axisHitRaces = 0;
  let axisFailRaces = 0;
  let axisFailHits = 0;

  for (const { outcome, selection } of entries) {
    if (!selection || selection.tickets.length === 0) {
      continue;
    }
    playedRaces += 1;
    const count = selection.tickets.length;
    totalTickets += count;
    const stake = count * UNIT_STAKE_YEN;
    totalStake += stake;

    const actualKey = trioKey(outcome.actual_top3);
    const isHit = selection.tickets.some((t) => t.key === actualKey);
    const axisInTop3 = outcome.actual_top3.includes(outcome.predicted_axis);
    if (axisInTop3) axisHitRaces += 1;
    else axisFailRaces += 1;

    if (isHit) {
      hitCount += 1;
      currentLosing = 0;
      if (!axisInTop3) axisFailHits += 1;
    } else {
      currentLosing += 1;
      if (currentLosing > maxLosing) maxLosing = currentLosing;
    }

    if (outcome.trio_payout_per_100_yen !== null) {
      payoutRaces += 1;
      const payout = isHit ? outcome.trio_payout_per_100_yen : 0;
      totalPayout += payout;
      if (payout > top1Payout) top1Payout = payout;
      cumulative += payout - stake;
      if (cumulative > peak) peak = cumulative;
      const dd = peak - cumulative;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }
  }

  const hasPayouts = payoutRaces > 0 && totalStake > 0;
  const roi = hasPayouts ? round((totalPayout / totalStake) * 100, 2) : null;
  const top1Share = hasPayouts && totalPayout > 0 ? round(top1Payout / totalPayout, 4) : null;
  const roiExclTop1 = hasPayouts ? round(((totalPayout - top1Payout) / totalStake) * 100, 2) : null;

  return {
    strategy: meta.strategy,
    model_id: meta.model_id,
    target_tickets: meta.target_tickets,
    total_races: totalRaces,
    played_races: playedRaces,
    skipped_races: totalRaces - playedRaces,
    coverage_rate: totalRaces > 0 ? round(playedRaces / totalRaces, 4) : 0,
    hit_count: hitCount,
    hit_rate: playedRaces > 0 ? round(hitCount / playedRaces, 4) : 0,
    avg_tickets: playedRaces > 0 ? round(totalTickets / playedRaces, 2) : 0,
    total_stake_yen: totalStake,
    total_payout_yen: totalPayout,
    payout_races: payoutRaces,
    roi,
    max_drawdown_yen: maxDrawdown,
    max_losing_streak: maxLosing,
    top1_payout_yen: top1Payout,
    top1_payout_share: top1Share,
    roi_excl_top1: roiExclTop1,
    axis_hit_races: axisHitRaces,
    axis_fail_races: axisFailRaces,
    axis_fail_hit_rate: axisFailRaces > 0 ? round(axisFailHits / axisFailRaces, 4) : null,
    safety: SAFETY_FLAGS,
  };
}
