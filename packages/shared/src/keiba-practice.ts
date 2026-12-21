import {
  computeRate,
  computeRoi,
  isLowSample,
  PRACTICE_SPLIT_LABELS,
  PRACTICE_SPLITS,
  type PracticeAdapter,
  type PracticeSplit,
  type PracticeStatsBucketCore,
  type PracticeTag,
} from "./practice-core";

export const KEIBA_PRACTICE_TRACKS = ["園田", "高知", "大井"] as const;
export type KeibaPracticeTrack = (typeof KEIBA_PRACTICE_TRACKS)[number];

export const KEIBA_HORSE_ROLES = ["axis", "partner", "hold", "exclude"] as const;
export type KeibaHorseRole = (typeof KEIBA_HORSE_ROLES)[number];

export const KEIBA_HORSE_ROLE_LABELS: Record<KeibaHorseRole, string> = {
  axis: "軸",
  partner: "相手",
  hold: "保留",
  exclude: "除外",
};

export const KEIBA_EXCLUDE_REASONS = [
  { code: "pace_disadvantage", label: "脚質不利" },
  { code: "draw_disadvantage", label: "枠不利" },
  { code: "poor_recent_form", label: "近走不振" },
  { code: "distance_mismatch", label: "距離不適" },
  { code: "track_condition", label: "コース・馬場不適" },
  { code: "overrated", label: "過剰評価" },
  { code: "class_up", label: "昇級・相手強化" },
  { code: "other", label: "その他" },
] as const;

export type KeibaExcludeReasonCode = (typeof KEIBA_EXCLUDE_REASONS)[number]["code"];

export const KEIBA_EXCLUDE_REASON_MAP: Record<KeibaExcludeReasonCode, string> = Object.fromEntries(
  KEIBA_EXCLUDE_REASONS.map((r) => [r.code, r.label]),
) as Record<KeibaExcludeReasonCode, string>;

export const KEIBA_RUNNING_STYLES = ["逃げ", "先行", "差し", "追込", "不明"] as const;
export type KeibaRunningStyle = (typeof KEIBA_RUNNING_STYLES)[number];

export const KEIBA_MISS_REASON_LABELS: Record<string, string> = {
  axis_missed: "軸飛び",
  partner_missed: "相手漏れ",
  excluded_came: "切った馬が来た",
  held_came: "保留馬が来た",
  upset_finish: "波乱決着(1-3人気全滅)",
};

export const KEIBA_TRAINING_PAYOUT_THRESHOLD_YEN = 11_000;

export const KEIBA_TENDENCY_BIASES = ["front", "closer", "flat", "unknown"] as const;
export type KeibaTendencyBias = (typeof KEIBA_TENDENCY_BIASES)[number];

export const KEIBA_TENDENCY_BIAS_LABELS: Record<KeibaTendencyBias, string> = {
  front: "前残り傾向",
  closer: "差し・追込傾向",
  flat: "フラット傾向",
  unknown: "判定不能",
};

export type KeibaTendencyAlignmentStatus = "aligned" | "diverged" | "neutral" | "insufficient";

export const KEIBA_TENDENCY_ALIGNMENT_LABELS: Record<KeibaTendencyAlignmentStatus, string> = {
  aligned: "傾向整合",
  diverged: "傾向逆行",
  neutral: "傾向フラット",
  insufficient: "比較材料不足",
};

export interface KeibaSameDayTendency {
  priorRaceCount: number;
  sampleTop3Count: number;
  frontTop3Count: number;
  closerTop3Count: number;
  frontTop3Rate: number | null;
  closerTop3Rate: number | null;
  innerTop3Count: number;
  outerTop3Count: number;
  bias: KeibaTendencyBias;
  label: string;
  summary: string;
}

export interface KeibaTendencyAlignmentRecord {
  priorRaceCount: number;
  dayBias: KeibaTendencyBias;
  dayBiasLabel: string;
  raceOutcomeBias: KeibaTendencyBias;
  raceOutcomeLabel: string;
  alignment: KeibaTendencyAlignmentStatus;
  alignmentLabel: string;
  axisStyle: KeibaRunningStyle;
  axisAligned: boolean | null;
  userTendencyRead?: KeibaTendencyBias | null;
  recordedAt: string;
}

export interface KeibaPriorRunSummary {
  date: string;
  track: string;
  distanceM: number | null;
  surface: string | null;
  fieldSize: number | null;
  finish: number | null;
  corners: number[];
  last3f: number | null;
}

export interface KeibaPracticeHorseRecord {
  horseNumber: number;
  drawNumber: number | null;
  horseName: string;
  sex: string | null;
  age: number | null;
  jockey: string | null;
  weightKg: number | null;
  trainer: string | null;
  bodyWeightKg: number | null;
  bodyWeightChangeKg: number | null;
  totalRecord: string | null;
  trackRecord: string | null;
  distanceRecord: string | null;
  bestTime: string | null;
  estimatedRunningStyle: KeibaRunningStyle;
  priorRuns: KeibaPriorRunSummary[];
  // 以下はレース後/確定情報（出題時には絶対に返さない）
  finishPosition: number | null;
  finishTime: string | null;
  margin: string | null;
  last3f: number | null;
  corners?: number[];
  popularity: number | null;
  winOdds: number | null;
}

export interface KeibaPracticeRaceRecord {
  raceId: string;
  date: string; // YYYY-MM-DD
  track: KeibaPracticeTrack;
  raceNumber: number;
  raceName: string;
  raceClass: string | null;
  scheduledStartAt: string | null;
  surface: "ダート" | "芝";
  turn: string | null;
  distanceM: number;
  fieldSize: number;
  weather?: string | null;
  going?: string | null;
  isFinalRace?: boolean;
  excludeFromTraining?: boolean;
  trainingExclusionReason?: string | null;
  split: PracticeSplit;
  horses: KeibaPracticeHorseRecord[];
  officialResult: {
    top3: [number, number, number];
    trioCombination: string; // sorted "a-b-c"
    trioOdds: number | null;
    trioPayoutPer100: number | null;
    winPayoutPer100: number | null;
  };
}

export interface KeibaPracticePreRaceHorse {
  horseNumber: number;
  drawNumber: number | null;
  horseName: string;
  sex: string | null;
  age: number | null;
  jockey: string | null;
  weightKg: number | null;
  trainer: string | null;
  bodyWeightKg: number | null;
  bodyWeightChangeKg: number | null;
  totalRecord: string | null;
  trackRecord: string | null;
  distanceRecord: string | null;
  bestTime: string | null;
  estimatedRunningStyle: KeibaRunningStyle;
  priorRuns: KeibaPriorRunSummary[];
  // オッズ表示が明示要求された場合のみ付与（標準はnull）
  winOdds?: number | null;
  popularity?: number | null;
}

export interface KeibaDataCompleteness {
  hasPriorRuns: boolean;
  priorRunHorseCount: number;
  priorRunCoverage: number;
  runningStyleKnownCount: number;
  isMaidenOrNewcomer: boolean;
  sufficient: boolean;
  level: "full" | "partial" | "minimal";
  reason: string | null;
}

export interface KeibaPaceProfile {
  frontRunnerCount: number;
  stalkerCount: number;
  closerCount: number;
  unknownStyleCount: number;
  earlyPaceIndex: number | null;
  projectedPace: "ハイ" | "ミドル" | "スロー" | "不明";
}

export interface KeibaPracticePreRaceInfo {
  raceId: string;
  date: string;
  track: KeibaPracticeTrack;
  raceNumber: number;
  raceName: string;
  raceClass: string | null;
  scheduledStartAt: string | null;
  surface: "ダート" | "芝";
  turn: string | null;
  distanceM: number;
  fieldSize: number;
  weather: string | null;
  going: string | null;
  isFinalRace?: boolean;
  split: PracticeSplit;
  oddsIncluded: boolean;
  dataCompleteness: KeibaDataCompleteness;
  paceProfile: KeibaPaceProfile;
  sameDayTendency?: KeibaSameDayTendency | null;
  horses: KeibaPracticePreRaceHorse[];
}

export interface KeibaPracticeFilterOptions {
  tracks?: KeibaPracticeTrack[];
  from?: string;
  to?: string;
  split?: PracticeSplit | "all";
  distanceBand?: "short" | "mile" | "middle";
  fieldSizeBand?: "small" | "medium" | "large";
  finalRaceMode?: "all" | "exclude" | "only";
  excludeTrainingExcluded?: boolean;
  excludeIds?: string[];
}

export interface KeibaPracticeCheckRequest {
  raceId: string;
  predictor: string;
  axis: number;
  partners: number[]; // 4頭固定
  classifications: Record<number, KeibaHorseRole>;
  excludeReasons: Record<number, KeibaExcludeReasonCode[]>;
  confidence: number; // 1..5
  tendencyRead?: KeibaTendencyBias;
  memo?: string;
}

export interface KeibaBaselineEval {
  strategyKey: "fav1_axis" | "fav2_axis";
  strategyLabel: string;
  axis: number | null;
  partners: number[];
  axisInTop3: boolean;
  partnersCapturedTop2: boolean;
  isHit: boolean;
  stakeYen: number;
  payoutYen: number;
  netYen: number;
}

export interface KeibaPracticeCheckResult {
  raceId: string;
  date: string;
  track: KeibaPracticeTrack;
  raceNumber: number;
  raceName: string;
  distanceM: number;
  fieldSize: number;
  weather: string | null;
  going: string | null;
  isFinalRace?: boolean;
  excludeFromTraining?: boolean;
  trainingExclusionReason?: string | null;
  split: PracticeSplit;
  predictor: string;
  confidence: number;
  isFirstAttempt: boolean;
  checkedAt: string;
  answer: {
    axis: number;
    partners: number[];
    classifications: Record<number, KeibaHorseRole>;
    excludeReasons: Record<number, KeibaExcludeReasonCode[]>;
    memo: string | null;
  };
  officialResult: {
    top3: [number, number, number];
    trioCombination: string;
    trioOdds: number | null;
    trioPayoutPer100: number | null;
    finishes: {
      horseNumber: number;
      horseName: string;
      jockey: string | null;
      finishPosition: number | null;
      popularity: number | null;
      winOdds: number | null;
      last3f: number | null;
      corners?: number[];
      role: KeibaHorseRole;
      excludeReasons: KeibaExcludeReasonCode[];
    }[];
  };
  evaluation: {
    axisInTop3: boolean;
    partnersInTop3Count: number;
    partnersCapturedTop2: boolean;
    excludedInTop3: number[];
    heldInTop3: number[];
    isHit: boolean;
    betCount: number; // 6点
    stakeYen: number; // 600円
    payoutYen: number;
    netYen: number;
    roi: number | null;
  };
  missReasonTags: PracticeTag[];
  baselines: KeibaBaselineEval[];
  tendencyAlignment?: KeibaTendencyAlignmentRecord | null;
}

export interface KeibaPracticeHistoryEntry {
  id?: number;
  raceId: string;
  date: string;
  track: KeibaPracticeTrack;
  raceNumber: number;
  raceName: string;
  distanceM: number;
  fieldSize: number;
  weather?: string | null;
  going?: string | null;
  isFinalRace?: boolean;
  excludeFromTraining?: boolean;
  split: PracticeSplit;
  predictor: string;
  confidence: number;
  isFirstAttempt: boolean;
  checkedAt: string;
  axis: number;
  partners: number[];
  axisInTop3: boolean;
  partnersInTop3Count: number;
  partnersCapturedTop2: boolean;
  excludedInTop3Count: number;
  isHit: boolean;
  stakeYen: number;
  payoutYen: number;
  netYen: number;
  missReasonTags: PracticeTag[];
  baselines: KeibaBaselineEval[];
  tendencyAlignment?: KeibaTendencyAlignmentRecord | null;
}

export interface KeibaPracticeStatsBucket extends PracticeStatsBucketCore {
  axisTop3Count: number;
  axisTop3Rate: number | null;
  partnerCaptureOpportunities: number; // axisTop3Count
  partnerCaptureCount: number; // partnersCapturedTop2 count
  partnerCaptureRate: number | null; // 軸成功時の相手2頭捕捉率
  excludedCleanCount: number;
  excludedCleanRate: number | null;
  hitCount: number;
  hitRate: number | null;
  totalStakeYen: number;
  totalPayoutYen: number;
  totalNetYen: number;
  roi: number | null;
}

export interface KeibaBaselineSummary {
  strategyKey: string;
  strategyLabel: string;
  n: number;
  axisTop3Count: number;
  axisTop3Rate: number | null;
  partnerCaptureCount: number;
  partnerCaptureRate: number | null;
  hitCount: number;
  hitRate: number | null;
  totalStakeYen: number;
  totalPayoutYen: number;
  totalNetYen: number;
  roi: number | null;
}

export interface KeibaPracticeStatsResponse {
  predictor: string | null;
  split: PracticeSplit | "all";
  availablePredictors: string[];
  overall: KeibaPracticeStatsBucket;
  baselines: KeibaBaselineSummary[];
  bySplit: KeibaPracticeStatsBucket[];
  byTrack: KeibaPracticeStatsBucket[];
  byDistanceBand: KeibaPracticeStatsBucket[];
  byFieldSizeBand: KeibaPracticeStatsBucket[];
  byConfidence: KeibaPracticeStatsBucket[];
  byFinalRace?: KeibaPracticeStatsBucket[];
  byTrainingExclusion?: KeibaPracticeStatsBucket[];
  byTendencyAlignment?: KeibaPracticeStatsBucket[];
  missReasonCounts: { code: string; label: string; count: number }[];
  recentHistory: KeibaPracticeHistoryEntry[];
}

export function isKeibaPracticeTrack(track: string): track is KeibaPracticeTrack {
  return (KEIBA_PRACTICE_TRACKS as readonly string[]).includes(track);
}

export function parseCornerOrder(raw: string | null | undefined): number[] {
  if (!raw) return [];
  return raw
    .normalize("NFKC")
    .split(/[-ー−]/)
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 18);
}

export function isKeibaFinalRace(
  raceName: string | null | undefined,
  raceClass?: string | null,
): boolean {
  return (raceName ?? "").includes("ファイナル") || (raceClass ?? "").includes("ファイナル");
}

export function isKeibaTrainingExcluded(record: {
  officialResult?: { trioPayoutPer100?: number | null } | null;
  excludeFromTraining?: boolean;
}): boolean {
  if (record.excludeFromTraining === true) return true;
  const payout = record.officialResult?.trioPayoutPer100;
  return payout != null && payout > KEIBA_TRAINING_PAYOUT_THRESHOLD_YEN;
}

function classifyRunnerPositionForTendency(
  horse: Pick<KeibaPracticeHorseRecord, "corners" | "estimatedRunningStyle">,
  fieldSize: number,
): "front" | "closer" | "unknown" {
  const corners = (horse.corners ?? []).filter((c) => Number.isFinite(c) && c >= 1 && c <= fieldSize);
  if (corners.length > 0 && fieldSize > 1) {
    const avg = corners.reduce((sum, c) => sum + c, 0) / corners.length;
    const ratio = (avg - 1) / (fieldSize - 1);
    return ratio <= 0.42 ? "front" : "closer";
  }
  if (horse.estimatedRunningStyle === "逃げ" || horse.estimatedRunningStyle === "先行") return "front";
  if (horse.estimatedRunningStyle === "差し" || horse.estimatedRunningStyle === "追込") return "closer";
  return "unknown";
}

/**
 * 同日・同場の確定済み前レース群から当日の傾向を算出する（当該レース以降は絶対に渡さない）。
 */
export function computeKeibaSameDayTendency(
  priorRaces: readonly KeibaPracticeRaceRecord[],
): KeibaSameDayTendency {
  let frontTop3Count = 0;
  let closerTop3Count = 0;
  let innerTop3Count = 0;
  let outerTop3Count = 0;
  let sampleTop3Count = 0;

  for (const r of priorRaces) {
    for (const h of r.horses) {
      if (h.finishPosition == null || h.finishPosition < 1 || h.finishPosition > 3) continue;
      sampleTop3Count++;
      const pos = classifyRunnerPositionForTendency(h, r.fieldSize);
      if (pos === "front") frontTop3Count++;
      else if (pos === "closer") closerTop3Count++;

      if (h.drawNumber != null) {
        if (h.drawNumber <= 4) innerTop3Count++;
        else outerTop3Count++;
      }
    }
  }

  const priorRaceCount = priorRaces.length;
  const knownStyleCount = frontTop3Count + closerTop3Count;
  const frontTop3Rate = computeRate(frontTop3Count, knownStyleCount);
  const closerTop3Rate = computeRate(closerTop3Count, knownStyleCount);

  let bias: KeibaTendencyBias = "flat";
  if (priorRaceCount === 0 || knownStyleCount < 3) {
    bias = "unknown";
  } else if ((frontTop3Rate ?? 0) >= 0.6) {
    bias = "front";
  } else if ((closerTop3Rate ?? 0) >= 0.55) {
    bias = "closer";
  }

  const label =
    priorRaceCount === 0
      ? "前レースデータなし"
      : bias === "unknown"
        ? "前レース集計中"
        : KEIBA_TENDENCY_BIAS_LABELS[bias];

  const summary =
    priorRaceCount === 0
      ? "当日同場の前レース実績はまだありません。"
      : knownStyleCount === 0
        ? `当日${priorRaceCount}R集計: 脚質/通過順データ不足`
        : `当日${priorRaceCount}R集計: 前残り${frontTop3Count}/${knownStyleCount} (${Math.round((frontTop3Rate ?? 0) * 100)}%)・内枠${innerTop3Count}/外枠${outerTop3Count}`;

  return {
    priorRaceCount,
    sampleTop3Count,
    frontTop3Count,
    closerTop3Count,
    frontTop3Rate,
    closerTop3Rate,
    innerTop3Count,
    outerTop3Count,
    bias,
    label,
    summary,
  };
}

export function evaluateKeibaTendencyAlignment(
  record: KeibaPracticeRaceRecord,
  sameDayTendency: KeibaSameDayTendency | null | undefined,
  axisHorseNumber: number,
  options?: { userTendencyRead?: KeibaTendencyBias | null; recordedAt?: string },
): KeibaTendencyAlignmentRecord {
  const top3Horses = record.horses.filter(
    (h) => h.finishPosition != null && h.finishPosition >= 1 && h.finishPosition <= 3,
  );
  let front = 0;
  let closer = 0;
  for (const h of top3Horses) {
    const pos = classifyRunnerPositionForTendency(h, record.fieldSize);
    if (pos === "front") front++;
    else if (pos === "closer") closer++;
  }

  let raceOutcomeBias: KeibaTendencyBias = "flat";
  if (front + closer === 0) raceOutcomeBias = "unknown";
  else if (front >= 2 && front > closer) raceOutcomeBias = "front";
  else if (closer >= 2 && closer > front) raceOutcomeBias = "closer";

  const dayBias = sameDayTendency?.bias ?? "unknown";
  let alignment: KeibaTendencyAlignmentStatus;
  if (!sameDayTendency || dayBias === "unknown" || raceOutcomeBias === "unknown") {
    alignment = "insufficient";
  } else if (dayBias === "flat" || raceOutcomeBias === "flat") {
    alignment = "neutral";
  } else if (dayBias === raceOutcomeBias) {
    alignment = "aligned";
  } else {
    alignment = "diverged";
  }

  const axisHorse = record.horses.find((h) => h.horseNumber === axisHorseNumber);
  const axisStyle: KeibaRunningStyle = axisHorse?.estimatedRunningStyle ?? "不明";
  let axisAligned: boolean | null = null;
  if (dayBias === "front") {
    if (axisStyle === "逃げ" || axisStyle === "先行") axisAligned = true;
    else if (axisStyle === "差し" || axisStyle === "追込") axisAligned = false;
  } else if (dayBias === "closer") {
    if (axisStyle === "差し" || axisStyle === "追込") axisAligned = true;
    else if (axisStyle === "逃げ" || axisStyle === "先行") axisAligned = false;
  }

  return {
    priorRaceCount: sameDayTendency?.priorRaceCount ?? 0,
    dayBias,
    dayBiasLabel: sameDayTendency?.label ?? KEIBA_TENDENCY_BIAS_LABELS[dayBias],
    raceOutcomeBias,
    raceOutcomeLabel: KEIBA_TENDENCY_BIAS_LABELS[raceOutcomeBias],
    alignment,
    alignmentLabel: KEIBA_TENDENCY_ALIGNMENT_LABELS[alignment],
    axisStyle,
    axisAligned,
    userTendencyRead: options?.userTendencyRead ?? null,
    recordedAt: options?.recordedAt ?? new Date().toISOString(),
  };
}

/**
 * 過去走のコーナー通過順位から脚質を推定する（当該レースの通過順位は絶対に使わない）。
 */
export function estimateRunningStyleFromCorners(
  priorRuns: readonly KeibaPriorRunSummary[],
): KeibaRunningStyle {
  const ratios: number[] = [];
  for (const run of priorRuns) {
    if (!run.fieldSize || run.fieldSize <= 1 || run.corners.length === 0) continue;
    const valid = run.corners.filter((c) => Number.isFinite(c) && c >= 1 && c <= run.fieldSize!);
    if (valid.length === 0) continue;
    const avgCorner = valid.reduce((sum, c) => sum + c, 0) / valid.length;
    ratios.push((avgCorner - 1) / (run.fieldSize - 1));
  }
  if (ratios.length === 0) return "不明";
  const meanRatio = ratios.reduce((sum, r) => sum + r, 0) / ratios.length;
  if (meanRatio <= 0.18) return "逃げ";
  if (meanRatio <= 0.42) return "先行";
  if (meanRatio <= 0.72) return "差し";
  return "追込";
}

/**
 * レースの出馬情報量（過去走・脚質データの充足度）を評価する。
 * リーク防止のためレース前情報（raceName / horses[].priorRuns / estimatedRunningStyle）のみを参照する。
 */
export function assessKeibaRaceDataCompleteness(
  race: {
    raceName: string;
    horses: readonly { priorRuns: readonly unknown[]; estimatedRunningStyle: KeibaRunningStyle }[];
  },
): KeibaDataCompleteness {
  const totalHorses = race.horses.length;
  const priorRunHorseCount = race.horses.filter((h) => h.priorRuns.length > 0).length;
  const priorRunCoverage =
    totalHorses > 0 ? Number((priorRunHorseCount / totalHorses).toFixed(3)) : 0;
  const runningStyleKnownCount = race.horses.filter(
    (h) => h.estimatedRunningStyle !== "不明",
  ).length;
  const isMaidenOrNewcomer = race.raceName.includes("新馬");
  const hasPriorRuns = priorRunHorseCount > 0;
  const sufficient = !isMaidenOrNewcomer && hasPriorRuns && priorRunCoverage >= 0.5;

  let level: KeibaDataCompleteness["level"];
  let reason: string | null = null;
  if (isMaidenOrNewcomer) {
    level = "minimal";
    reason = "新馬戦のため過去走材料が不足しています";
  } else if (!hasPriorRuns) {
    level = "minimal";
    reason = "全馬の過去走データがありません";
  } else if (priorRunCoverage < 0.5) {
    level = "minimal";
    reason = "過去走データがある馬が半数未満です";
  } else if (priorRunCoverage < 0.8) {
    level = "partial";
    reason = "一部に過去走データがない馬が含まれます";
  } else {
    level = "full";
  }

  return {
    hasPriorRuns,
    priorRunHorseCount,
    priorRunCoverage,
    runningStyleKnownCount,
    isMaidenOrNewcomer,
    sufficient,
    level,
    reason,
  };
}

export function computeKeibaPaceProfile(
  horses: readonly {
    estimatedRunningStyle: KeibaRunningStyle;
    priorRuns: readonly KeibaPriorRunSummary[];
  }[],
): KeibaPaceProfile {
  let frontRunnerCount = 0;
  let stalkerCount = 0;
  let closerCount = 0;
  let unknownStyleCount = 0;
  const horseTenRatios: number[] = [];

  for (const h of horses) {
    if (h.estimatedRunningStyle === "逃げ") frontRunnerCount++;
    else if (h.estimatedRunningStyle === "先行") stalkerCount++;
    else if (h.estimatedRunningStyle === "差し" || h.estimatedRunningStyle === "追込") closerCount++;
    else unknownStyleCount++;

    const runRatios: number[] = [];
    for (const run of h.priorRuns) {
      if (!run.fieldSize || run.fieldSize <= 1 || run.corners.length === 0) continue;
      const firstCorner = run.corners[0];
      if (!Number.isFinite(firstCorner) || firstCorner < 1 || firstCorner > run.fieldSize) continue;
      runRatios.push((firstCorner - 1) / (run.fieldSize - 1));
    }
    if (runRatios.length > 0) {
      horseTenRatios.push(runRatios.reduce((sum, r) => sum + r, 0) / runRatios.length);
    }
  }

  const earlyPaceIndex =
    horseTenRatios.length >= 2
      ? Math.round(
          (1 - horseTenRatios.reduce((sum, r) => sum + r, 0) / horseTenRatios.length) * 100,
        )
      : null;

  const knownCount = frontRunnerCount + stalkerCount + closerCount;
  let projectedPace: KeibaPaceProfile["projectedPace"];
  if (knownCount < 3) {
    projectedPace = "不明";
  } else if (frontRunnerCount >= 3 || (frontRunnerCount >= 2 && (earlyPaceIndex ?? 0) >= 60)) {
    projectedPace = "ハイ";
  } else if (frontRunnerCount === 0 && stalkerCount <= 2) {
    projectedPace = "スロー";
  } else {
    projectedPace = "ミドル";
  }

  return {
    frontRunnerCount,
    stalkerCount,
    closerCount,
    unknownStyleCount,
    earlyPaceIndex,
    projectedPace,
  };
}

/**
 * 単勝オッズから人気順位を補完する（既に人気順位がある場合は変更しない）。
 */
export function fillPopularityFromWinOdds<
  T extends { popularity: number | null; winOdds: number | null },
>(horses: T[]): T[] {
  if (horses.some((h) => h.popularity != null && h.popularity >= 1)) {
    return horses;
  }
  const ranked = horses
    .filter((h) => h.winOdds != null && Number.isFinite(h.winOdds) && h.winOdds > 0)
    .sort((a, b) => (a.winOdds ?? 9999) - (b.winOdds ?? 9999));
  let rank = 1;
  for (let i = 0; i < ranked.length; i++) {
    if (i > 0 && ranked[i].winOdds !== ranked[i - 1].winOdds) {
      rank = i + 1;
    }
    ranked[i].popularity = rank;
  }
  return horses;
}

/**
 * リーク防止済み出馬表を生成する。
 * 着順・タイム・上がり3F・通過順・払戻・確定オッズ・人気を厳格に除外する。
 */
export function buildKeibaPreRaceInfo(
  record: KeibaPracticeRaceRecord,
  options?: { includeOdds?: boolean; sameDayTendency?: KeibaSameDayTendency | null },
): KeibaPracticePreRaceInfo {
  const includeOdds = options?.includeOdds === true;
  return {
    raceId: record.raceId,
    date: record.date,
    track: record.track,
    raceNumber: record.raceNumber,
    raceName: record.raceName,
    raceClass: record.raceClass,
    scheduledStartAt: record.scheduledStartAt,
    surface: record.surface,
    turn: record.turn,
    distanceM: record.distanceM,
    fieldSize: record.fieldSize,
    weather: record.weather ?? null,
    going: record.going ?? null,
    isFinalRace: record.isFinalRace ?? isKeibaFinalRace(record.raceName, record.raceClass),
    split: record.split,
    oddsIncluded: includeOdds,
    dataCompleteness: assessKeibaRaceDataCompleteness(record),
    paceProfile: computeKeibaPaceProfile(record.horses),
    ...(options?.sameDayTendency !== undefined ? { sameDayTendency: options.sameDayTendency } : {}),
    horses: [...record.horses]
      .sort((a, b) => a.horseNumber - b.horseNumber)
      .map((h) => ({
        horseNumber: h.horseNumber,
        drawNumber: h.drawNumber,
        horseName: h.horseName,
        sex: h.sex,
        age: h.age,
        jockey: h.jockey,
        weightKg: h.weightKg,
        trainer: h.trainer,
        bodyWeightKg: h.bodyWeightKg,
        bodyWeightChangeKg: h.bodyWeightChangeKg,
        totalRecord: h.totalRecord,
        trackRecord: h.trackRecord,
        distanceRecord: h.distanceRecord,
        bestTime: h.bestTime,
        estimatedRunningStyle: h.estimatedRunningStyle,
        priorRuns: h.priorRuns,
        ...(includeOdds ? { winOdds: h.winOdds, popularity: h.popularity } : {}),
      })),
  };
}

export function getDistanceBand(distanceM: number): "short" | "mile" | "middle" {
  if (distanceM <= 1230) return "short";
  if (distanceM <= 1600) return "mile";
  return "middle";
}

export function getDistanceBandLabel(band: "short" | "mile" | "middle"): string {
  if (band === "short") return "短距離 (~1230m)";
  if (band === "mile") return "マイル (1300-1600m)";
  return "中距離 (1700m~)";
}

export function getFieldSizeBand(fieldSize: number): "small" | "medium" | "large" {
  if (fieldSize <= 8) return "small";
  if (fieldSize <= 11) return "medium";
  return "large";
}

export function getFieldSizeBandLabel(band: "small" | "medium" | "large"): string {
  if (band === "small") return "少頭数 (~8頭)";
  if (band === "medium") return "中頭数 (9-11頭)";
  return "多頭数 (12頭~)";
}

export function matchesKeibaPracticeFilter(
  race: Pick<KeibaPracticePreRaceInfo, "raceId" | "date" | "track" | "distanceM" | "fieldSize" | "split"> & {
    raceName?: string;
    raceClass?: string | null;
    isFinalRace?: boolean;
    excludeFromTraining?: boolean;
    officialResult?: { trioPayoutPer100?: number | null };
  },
  filter: KeibaPracticeFilterOptions,
): boolean {
  if (filter.tracks && filter.tracks.length > 0 && !filter.tracks.includes(race.track)) return false;
  if (filter.from && race.date < filter.from) return false;
  if (filter.to && race.date > filter.to) return false;
  if (filter.split && filter.split !== "all" && race.split !== filter.split) return false;
  if (filter.distanceBand && getDistanceBand(race.distanceM) !== filter.distanceBand) return false;
  if (filter.fieldSizeBand && getFieldSizeBand(race.fieldSize) !== filter.fieldSizeBand) return false;
  if (filter.finalRaceMode && filter.finalRaceMode !== "all") {
    const isFinal = race.isFinalRace ?? isKeibaFinalRace(race.raceName, race.raceClass);
    if (filter.finalRaceMode === "exclude" && isFinal) return false;
    if (filter.finalRaceMode === "only" && !isFinal) return false;
  }
  if (filter.excludeTrainingExcluded && isKeibaTrainingExcluded(race)) return false;
  if (filter.excludeIds && filter.excludeIds.includes(race.raceId)) return false;
  return true;
}

export function parseKeibaPracticeCheckRequest(body: unknown): KeibaPracticeCheckRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("リクエスト形式が不正です");
  }
  const obj = body as Record<string, unknown>;
  const raceId = typeof obj.raceId === "string" ? obj.raceId.trim() : "";
  if (!raceId) throw new Error("raceId が必要です");

  const predictor =
    typeof obj.predictor === "string" && obj.predictor.trim()
      ? obj.predictor.trim().slice(0, 40)
      : "soso";

  const axis = Number(obj.axis);
  if (!Number.isInteger(axis) || axis < 1 || axis > 18) {
    throw new Error("軸馬は1〜18の馬番を1頭指定してください");
  }

  if (!Array.isArray(obj.partners) || obj.partners.length !== 4) {
    throw new Error("相手馬はちょうど4頭指定してください");
  }
  const partners = obj.partners.map((p) => Number(p));
  if (partners.some((p) => !Number.isInteger(p) || p < 1 || p > 18)) {
    throw new Error("相手馬の馬番が不正です");
  }
  if (new Set(partners).size !== 4) {
    throw new Error("相手馬に重複があります");
  }
  if (partners.includes(axis)) {
    throw new Error("軸馬と相手馬が重複しています");
  }

  const confidence = obj.confidence === undefined ? 3 : Number(obj.confidence);
  if (!Number.isInteger(confidence) || confidence < 1 || confidence > 5) {
    throw new Error("自信度は1〜5の整数で指定してください");
  }

  const classifications: Record<number, KeibaHorseRole> = {};
  if (obj.classifications && typeof obj.classifications === "object" && !Array.isArray(obj.classifications)) {
    for (const [k, v] of Object.entries(obj.classifications as Record<string, unknown>)) {
      const num = Number(k);
      if (Number.isInteger(num) && num >= 1 && num <= 18 && typeof v === "string" && (KEIBA_HORSE_ROLES as readonly string[]).includes(v)) {
        classifications[num] = v as KeibaHorseRole;
      }
    }
  }
  classifications[axis] = "axis";
  for (const p of partners) classifications[p] = "partner";

  const excludeReasons: Record<number, KeibaExcludeReasonCode[]> = {};
  if (obj.excludeReasons && typeof obj.excludeReasons === "object" && !Array.isArray(obj.excludeReasons)) {
    for (const [k, v] of Object.entries(obj.excludeReasons as Record<string, unknown>)) {
      const num = Number(k);
      if (!Number.isInteger(num) || !Array.isArray(v)) continue;
      const valid = v.filter(
        (code): code is KeibaExcludeReasonCode =>
          typeof code === "string" && code in KEIBA_EXCLUDE_REASON_MAP,
      );
      if (valid.length > 0) excludeReasons[num] = [...new Set(valid)];
    }
  }

  const tendencyRead =
    typeof obj.tendencyRead === "string" &&
    (KEIBA_TENDENCY_BIASES as readonly string[]).includes(obj.tendencyRead)
      ? (obj.tendencyRead as KeibaTendencyBias)
      : undefined;

  const memo = typeof obj.memo === "string" && obj.memo.trim() ? obj.memo.trim().slice(0, 500) : undefined;

  return {
    raceId,
    predictor,
    axis,
    partners,
    classifications,
    excludeReasons,
    confidence,
    ...(tendencyRead ? { tendencyRead } : {}),
    memo,
  };
}

function evaluateTrioAxisPartners(
  axis: number,
  partners: number[],
  top3: readonly [number, number, number],
  trioPayoutPer100: number | null,
): {
  axisInTop3: boolean;
  partnersInTop3Count: number;
  partnersCapturedTop2: boolean;
  isHit: boolean;
  stakeYen: number;
  payoutYen: number;
  netYen: number;
} {
  const top3Set = new Set<number>(top3);
  const axisInTop3 = top3Set.has(axis);
  const partnersInTop3Count = partners.filter((p) => top3Set.has(p)).length;
  const partnersCapturedTop2 = axisInTop3 && partnersInTop3Count >= 2;
  const isHit = partnersCapturedTop2;
  // 相手4頭流し = 4C2 = 6点 × 100円 = 600円
  const stakeYen = 600;
  const payoutYen = isHit && trioPayoutPer100 != null ? trioPayoutPer100 : 0;
  const netYen = payoutYen - stakeYen;
  return {
    axisInTop3,
    partnersInTop3Count,
    partnersCapturedTop2,
    isHit,
    stakeYen,
    payoutYen,
    netYen,
  };
}

export function evaluateKeibaBaselines(
  record: KeibaPracticeRaceRecord,
): KeibaBaselineEval[] {
  const rankedByPop = [...record.horses]
    .filter((h) => h.popularity != null && h.popularity >= 1)
    .sort((a, b) => (a.popularity ?? 99) - (b.popularity ?? 99) || a.horseNumber - b.horseNumber);

  const strategies: { key: "fav1_axis" | "fav2_axis"; label: string; axisIdx: number }[] = [
    { key: "fav1_axis", label: "1番人気軸(相手2-5人気)", axisIdx: 0 },
    { key: "fav2_axis", label: "2番人気軸(相手1,3-5人気)", axisIdx: 1 },
  ];

  const top3 = record.officialResult.top3;
  const payout = record.officialResult.trioPayoutPer100;

  return strategies.map((st) => {
    if (rankedByPop.length < 5 || !rankedByPop[st.axisIdx]) {
      return {
        strategyKey: st.key,
        strategyLabel: st.label,
        axis: null,
        partners: [],
        axisInTop3: false,
        partnersCapturedTop2: false,
        isHit: false,
        stakeYen: 0,
        payoutYen: 0,
        netYen: 0,
      };
    }
    const axis = rankedByPop[st.axisIdx].horseNumber;
    const partners = rankedByPop
      .filter((_, idx) => idx !== st.axisIdx)
      .slice(0, 4)
      .map((h) => h.horseNumber);
    const ev = evaluateTrioAxisPartners(axis, partners, top3, payout);
    return {
      strategyKey: st.key,
      strategyLabel: st.label,
      axis,
      partners,
      axisInTop3: ev.axisInTop3,
      partnersCapturedTop2: ev.partnersCapturedTop2,
      isHit: ev.isHit,
      stakeYen: ev.stakeYen,
      payoutYen: ev.payoutYen,
      netYen: ev.netYen,
    };
  });
}

export function evaluateKeibaPractice(
  record: KeibaPracticeRaceRecord,
  req: KeibaPracticeCheckRequest,
  options: { isFirstAttempt: boolean; checkedAt?: string; sameDayTendency?: KeibaSameDayTendency | null },
): KeibaPracticeCheckResult {
  const horseNums = new Set(record.horses.map((h) => h.horseNumber));
  if (!horseNums.has(req.axis)) {
    throw new Error(`軸馬 ${req.axis} はこのレースの出走馬に存在しません`);
  }
  for (const p of req.partners) {
    if (!horseNums.has(p)) {
      throw new Error(`相手馬 ${p} はこのレースの出走馬に存在しません`);
    }
  }

  const classifications: Record<number, KeibaHorseRole> = {};
  for (const h of record.horses) {
    if (h.horseNumber === req.axis) classifications[h.horseNumber] = "axis";
    else if (req.partners.includes(h.horseNumber)) classifications[h.horseNumber] = "partner";
    else classifications[h.horseNumber] = req.classifications[h.horseNumber] ?? "hold";
  }

  const top3 = record.officialResult.top3;
  const top3Set = new Set<number>(top3);
  const ev = evaluateTrioAxisPartners(
    req.axis,
    req.partners,
    top3,
    record.officialResult.trioPayoutPer100,
  );

  const excludedInTop3 = record.horses
    .filter((h) => classifications[h.horseNumber] === "exclude" && top3Set.has(h.horseNumber))
    .map((h) => h.horseNumber);
  const heldInTop3 = record.horses
    .filter((h) => classifications[h.horseNumber] === "hold" && top3Set.has(h.horseNumber))
    .map((h) => h.horseNumber);

  const missTags: PracticeTag[] = [];
  const pushTag = (code: string) => {
    const label = KEIBA_MISS_REASON_LABELS[code] ?? code;
    if (!missTags.some((t) => t.code === code)) missTags.push({ code, label });
  };

  if (!ev.isHit) {
    if (!ev.axisInTop3) pushTag("axis_missed");
    else pushTag("partner_missed");
    if (excludedInTop3.length > 0) pushTag("excluded_came");
    if (heldInTop3.length > 0) pushTag("held_came");
    const top3Pops = record.horses
      .filter((h) => top3Set.has(h.horseNumber))
      .map((h) => h.popularity);
    if (top3Pops.length > 0 && top3Pops.every((p) => p == null || p > 3)) {
      pushTag("upset_finish");
    }
  } else if (excludedInTop3.length > 0) {
    // 的中しても切った馬が来た場合は振り返り用に記録しておく（任意）
    pushTag("excluded_came");
  }

  const checkedAt = options.checkedAt ?? new Date().toISOString();
  const finishes = [...record.horses]
    .sort((a, b) => (a.finishPosition ?? 99) - (b.finishPosition ?? 99) || a.horseNumber - b.horseNumber)
    .map((h) => ({
      horseNumber: h.horseNumber,
      horseName: h.horseName,
      jockey: h.jockey,
      finishPosition: h.finishPosition,
      popularity: h.popularity,
      winOdds: h.winOdds,
      last3f: h.last3f,
      ...(h.corners && h.corners.length > 0 ? { corners: h.corners } : {}),
      role: classifications[h.horseNumber],
      excludeReasons: req.excludeReasons[h.horseNumber] ?? [],
    }));

  const isFinalRace = record.isFinalRace ?? isKeibaFinalRace(record.raceName, record.raceClass);
  const excludeFromTraining = isKeibaTrainingExcluded(record);
  const trainingExclusionReason = excludeFromTraining
    ? record.trainingExclusionReason ?? "trio_payout_over_11000"
    : null;
  const tendencyAlignment = options.sameDayTendency
    ? evaluateKeibaTendencyAlignment(record, options.sameDayTendency, req.axis, {
        userTendencyRead: req.tendencyRead ?? null,
        recordedAt: checkedAt,
      })
    : null;

  return {
    raceId: record.raceId,
    date: record.date,
    track: record.track,
    raceNumber: record.raceNumber,
    raceName: record.raceName,
    distanceM: record.distanceM,
    fieldSize: record.fieldSize,
    weather: record.weather ?? null,
    going: record.going ?? null,
    isFinalRace,
    excludeFromTraining,
    trainingExclusionReason,
    split: record.split,
    predictor: req.predictor,
    confidence: req.confidence,
    isFirstAttempt: options.isFirstAttempt,
    checkedAt,
    answer: {
      axis: req.axis,
      partners: req.partners,
      classifications,
      excludeReasons: req.excludeReasons,
      memo: req.memo ?? null,
    },
    officialResult: {
      top3,
      trioCombination: record.officialResult.trioCombination,
      trioOdds: record.officialResult.trioOdds,
      trioPayoutPer100: record.officialResult.trioPayoutPer100,
      finishes,
    },
    evaluation: {
      axisInTop3: ev.axisInTop3,
      partnersInTop3Count: ev.partnersInTop3Count,
      partnersCapturedTop2: ev.partnersCapturedTop2,
      excludedInTop3,
      heldInTop3,
      isHit: ev.isHit,
      betCount: 6,
      stakeYen: ev.stakeYen,
      payoutYen: ev.payoutYen,
      netYen: ev.netYen,
      roi: computeRoi(ev.payoutYen, ev.stakeYen),
    },
    missReasonTags: missTags,
    baselines: evaluateKeibaBaselines(record),
    ...(tendencyAlignment ? { tendencyAlignment } : {}),
  };
}

function buildKeibaStatsBucket(
  key: string,
  label: string,
  entries: readonly KeibaPracticeHistoryEntry[],
): KeibaPracticeStatsBucket {
  const n = entries.length;
  let axisTop3Count = 0;
  let partnerCaptureCount = 0;
  let excludedCleanCount = 0;
  let hitCount = 0;
  let totalStakeYen = 0;
  let totalPayoutYen = 0;
  let totalNetYen = 0;

  for (const e of entries) {
    if (e.axisInTop3) axisTop3Count++;
    if (e.partnersCapturedTop2) partnerCaptureCount++;
    if (e.excludedInTop3Count === 0) excludedCleanCount++;
    if (e.isHit) hitCount++;
    totalStakeYen += e.stakeYen;
    totalPayoutYen += e.payoutYen;
    totalNetYen += e.netYen;
  }

  return {
    key,
    label,
    n,
    lowSample: isLowSample(n),
    axisTop3Count,
    axisTop3Rate: computeRate(axisTop3Count, n),
    partnerCaptureOpportunities: axisTop3Count,
    partnerCaptureCount,
    partnerCaptureRate: computeRate(partnerCaptureCount, axisTop3Count),
    excludedCleanCount,
    excludedCleanRate: computeRate(excludedCleanCount, n),
    hitCount,
    hitRate: computeRate(hitCount, n),
    totalStakeYen,
    totalPayoutYen,
    totalNetYen,
    roi: computeRoi(totalPayoutYen, totalStakeYen),
  };
}

export function summarizeKeibaPracticeHistory(
  rawEntries: readonly KeibaPracticeHistoryEntry[],
  options: {
    predictor: string | null;
    split: PracticeSplit | "all";
    availablePredictors: string[];
  },
): KeibaPracticeStatsResponse {
  // 初回回答のみを集計対象とする（リーク防止）
  const firstAttempts = rawEntries.filter((e) => e.isFirstAttempt);
  const filtered = options.split === "all"
    ? firstAttempts
    : firstAttempts.filter((e) => e.split === options.split);

  const overall = buildKeibaStatsBucket("overall", "全体 (初回回答)", filtered);

  // 同レース群での単純戦略比較
  const baselineKeys: ("fav1_axis" | "fav2_axis")[] = ["fav1_axis", "fav2_axis"];
  const baselines: KeibaBaselineSummary[] = baselineKeys.map((bKey) => {
    let n = 0;
    let axisTop3Count = 0;
    let partnerCaptureCount = 0;
    let hitCount = 0;
    let totalStakeYen = 0;
    let totalPayoutYen = 0;
    let totalNetYen = 0;
    let label = bKey === "fav1_axis" ? "1番人気軸(相手2-5人気)" : "2番人気軸(相手1,3-5人気)";

    for (const e of filtered) {
      const b = e.baselines.find((x) => x.strategyKey === bKey);
      if (!b || b.axis == null) continue;
      label = b.strategyLabel;
      n++;
      if (b.axisInTop3) axisTop3Count++;
      if (b.partnersCapturedTop2) partnerCaptureCount++;
      if (b.isHit) hitCount++;
      totalStakeYen += b.stakeYen;
      totalPayoutYen += b.payoutYen;
      totalNetYen += b.netYen;
    }

    return {
      strategyKey: bKey,
      strategyLabel: label,
      n,
      axisTop3Count,
      axisTop3Rate: computeRate(axisTop3Count, n),
      partnerCaptureCount,
      partnerCaptureRate: computeRate(partnerCaptureCount, axisTop3Count),
      hitCount,
      hitRate: computeRate(hitCount, n),
      totalStakeYen,
      totalPayoutYen,
      totalNetYen,
      roi: computeRoi(totalPayoutYen, totalStakeYen),
    };
  });

  const bySplit = PRACTICE_SPLITS.map((sp) =>
    buildKeibaStatsBucket(
      sp,
      PRACTICE_SPLIT_LABELS[sp],
      firstAttempts.filter((e) => e.split === sp),
    ),
  );

  const byTrack = KEIBA_PRACTICE_TRACKS.map((tr) =>
    buildKeibaStatsBucket(
      tr,
      tr,
      filtered.filter((e) => e.track === tr),
    ),
  ).filter((b) => b.n > 0);

  const distBands: ("short" | "mile" | "middle")[] = ["short", "mile", "middle"];
  const byDistanceBand = distBands
    .map((band) =>
      buildKeibaStatsBucket(
        band,
        getDistanceBandLabel(band),
        filtered.filter((e) => getDistanceBand(e.distanceM) === band),
      ),
    )
    .filter((b) => b.n > 0);

  const sizeBands: ("small" | "medium" | "large")[] = ["small", "medium", "large"];
  const byFieldSizeBand = sizeBands
    .map((band) =>
      buildKeibaStatsBucket(
        band,
        getFieldSizeBandLabel(band),
        filtered.filter((e) => getFieldSizeBand(e.fieldSize) === band),
      ),
    )
    .filter((b) => b.n > 0);

  const byConfidence = [5, 4, 3, 2, 1]
    .map((conf) =>
      buildKeibaStatsBucket(
        String(conf),
        `自信度 ${conf}`,
        filtered.filter((e) => e.confidence === conf),
      ),
    )
    .filter((b) => b.n > 0);

  const byFinalRace = [
    buildKeibaStatsBucket(
      "normal",
      "通常レース",
      filtered.filter((e) => !(e.isFinalRace ?? isKeibaFinalRace(e.raceName))),
    ),
    buildKeibaStatsBucket(
      "final",
      "ファイナル(別枠)",
      filtered.filter((e) => e.isFinalRace ?? isKeibaFinalRace(e.raceName)),
    ),
  ].filter((b) => b.n > 0);

  const byTrainingExclusion = [
    buildKeibaStatsBucket(
      "included",
      "学習対象(三連複11,000円以下)",
      filtered.filter((e) => !e.excludeFromTraining),
    ),
    buildKeibaStatsBucket(
      "excluded",
      "学習除外(三連複11,000円超)",
      filtered.filter((e) => Boolean(e.excludeFromTraining)),
    ),
  ].filter((b) => b.n > 0);

  const alignmentStatuses: KeibaTendencyAlignmentStatus[] = [
    "aligned",
    "diverged",
    "neutral",
    "insufficient",
  ];
  const byTendencyAlignment = alignmentStatuses
    .map((st) =>
      buildKeibaStatsBucket(
        st,
        KEIBA_TENDENCY_ALIGNMENT_LABELS[st],
        filtered.filter((e) => (e.tendencyAlignment?.alignment ?? "insufficient") === st),
      ),
    )
    .filter((b) => b.n > 0);

  const missMap = new Map<string, { code: string; label: string; count: number }>();
  for (const e of filtered) {
    for (const tag of e.missReasonTags) {
      const prev = missMap.get(tag.code);
      if (prev) prev.count++;
      else missMap.set(tag.code, { code: tag.code, label: tag.label, count: 1 });
    }
  }
  const missReasonCounts = [...missMap.values()].sort((a, b) => b.count - a.count);

  return {
    predictor: options.predictor,
    split: options.split,
    availablePredictors: options.availablePredictors,
    overall,
    baselines,
    bySplit,
    byTrack,
    byDistanceBand,
    byFieldSizeBand,
    byConfidence,
    byFinalRace,
    byTrainingExclusion,
    byTendencyAlignment,
    missReasonCounts,
    recentHistory: filtered.slice(0, 50),
  };
}

export const keibaPracticeAdapter: PracticeAdapter<
  KeibaPracticePreRaceInfo,
  KeibaPracticeCheckRequest,
  KeibaPracticeCheckResult,
  KeibaPracticeStatsResponse
> = {
  sport: "keiba",
  sanitizePreRace(raw: unknown): KeibaPracticePreRaceInfo {
    return buildKeibaPreRaceInfo(raw as KeibaPracticeRaceRecord);
  },
  evaluateAnswer(raw: unknown, answer: KeibaPracticeCheckRequest): KeibaPracticeCheckResult {
    return evaluateKeibaPractice(raw as KeibaPracticeRaceRecord, answer, { isFirstAttempt: true });
  },
  summarizeStats(entries: readonly unknown[]): KeibaPracticeStatsResponse {
    return summarizeKeibaPracticeHistory(entries as readonly KeibaPracticeHistoryEntry[], {
      predictor: null,
      split: "all",
      availablePredictors: [],
    });
  },
};
