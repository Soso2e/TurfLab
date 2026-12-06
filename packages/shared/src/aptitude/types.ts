/**
 * モデル固有レース適性判定システム（研究専用・仮想運用）。
 * 本番購入モデル・既存156戦略の契約・既存残高には一切影響しない。
 */

export const APTITUDE_VERSION = "boat-model-aptitude-v1" as const;

export const APTITUDE_POLICIES = [
  "avoid-weak",
  "positive",
  "top50",
  "top30",
] as const;

export type AptitudePolicy = (typeof APTITUDE_POLICIES)[number];
export type AptitudeClassification = "strength" | "weakness" | "neutral" | "insufficient";
export type AptitudeVerdict = "suitable" | "neutral" | "unsuitable";
export type AptitudeConfidence = "high" | "medium" | "low";

export interface ConditionTag {
  /** 条件の一意キー (例: "boat1:A1", "boat1:A1&scenario:in_dominant") */
  key: string;
  /** 軸名 (例: "boat1", "boat1&scenario") */
  axis: string;
  /** 軸の値 (例: "A1", "A1&in_dominant") */
  value: string;
  /** 人間可読ラベル */
  label: string;
  /** 1=単一条件, 2=2条件交互作用 */
  order: 1 | 2;
}

export interface AptitudeConfig {
  /** 学習時の1R払戻上限キャップ（円）。万舟1発による過剰適合を防ぐ。既定 3000円（15倍相当）。 */
  payoutCapYen: number;
  /** 単一条件の最小サンプル数（精算済み）。既定 30R。 */
  minSamplesOrder1: number;
  /** 2条件交互作用の最小サンプル数（精算済み）。既定 40R。 */
  minSamplesOrder2: number;
  /** 経験ベイズ縮小の事前重み（単一条件）。既定 40R。 */
  priorWeightOrder1: number;
  /** 経験ベイズ縮小の事前重み（交互作用条件）。既定 60R。 */
  priorWeightOrder2: number;
  /** 得意/苦手条件と分類するための最小縮小エッジ（ROI差、例: 0.03 = +3pt）。 */
  edgeThreshold: number;
  /** 適性あり(suitable)と判定するスコア下限。 */
  suitableScoreThreshold: number;
  /** 適性なし(unsuitable)と判定するスコア上限。 */
  unsuitableScoreThreshold: number;
  /** 適性判定を開始する最小過去観測数（ウォームアップ期間）。 */
  minProfileSamples: number;
}

export const DEFAULT_APTITUDE_CONFIG: AptitudeConfig = {
  payoutCapYen: 3000,
  minSamplesOrder1: 30,
  minSamplesOrder2: 40,
  priorWeightOrder1: 40,
  priorWeightOrder2: 60,
  edgeThreshold: 0.03,
  suitableScoreThreshold: 0.025,
  unsuitableScoreThreshold: -0.025,
  minProfileSamples: 60,
};

export interface ConditionPerformance {
  key: string;
  axis: string;
  label: string;
  order: 1 | 2;
  settled: number;
  normal: number;
  hits: number;
  hitRate: number | null;
  hitRate95: [number, number] | null;
  stake: number;
  payout: number;
  refund: number;
  net: number;
  roi: number | null;
  roiDiff: number | null;
  trimmedRoi: number | null;
  trimmedRoiDiff: number | null;
  cappedRoi: number | null;
  cappedRoiDiff: number | null;
  shrunkRoi: number | null;
  shrunkEdge: number;
  shrunkHitRateDiff: number;
  logLoss: number | null;
  logLossDiff: number | null;
  firstHalfRoiDiff: number | null;
  secondHalfRoiDiff: number | null;
  periodConsistent: boolean;
  dayCount: number;
  dayZScore: number | null;
  pValue: number | null;
  fdrQValue: number | null;
  classification: AptitudeClassification;
  reliability: number;
}

export interface ModelBaselineStats {
  settled: number;
  normal: number;
  hits: number;
  hitRate: number | null;
  roi: number | null;
  trimmedRoi: number | null;
  cappedRoi: number;
  logLoss: number | null;
}

export interface ModelAptitudeProfile {
  version: typeof APTITUDE_VERSION;
  modelId: string;
  modelLabel: string;
  role: string;
  asOfDate: string;
  trainingRaces: number;
  baseline: ModelBaselineStats;
  conditions: Record<string, ConditionPerformance>;
  strengths: ConditionPerformance[];
  weaknesses: ConditionPerformance[];
  /** 過去の out-of-sample 適性スコアの昇順配列（分位閾値較正用） */
  historicalScores: number[];
}

export interface ConditionEvidence {
  key: string;
  axis: string;
  label: string;
  order: 1 | 2;
  classification: AptitudeClassification;
  settled: number;
  hits: number;
  hitRate: number | null;
  roi: number | null;
  trimmedRoi: number | null;
  roiDiff: number | null;
  shrunkEdge: number;
  periodConsistent: boolean;
  fdrQValue: number | null;
  contribution: number;
}

export interface ModelPredictionSnapshot {
  tickets: string[];
  probability: number | null;
  top1Boat: number | null;
  top5: { combination: string; probability: number }[];
  nativeAllowed: boolean;
  distribution: { combination: string; probability: number }[] | null;
}

export type AptitudeDecisionReason =
  | "aptitude-suitable"
  | "aptitude-neutral-bet"
  | "aptitude-neutral-skip"
  | "aptitude-unsuitable"
  | "below-quantile"
  | "native-skip"
  | "no-tickets"
  | "warmup";

export interface ModelRaceAptitude {
  modelId: string;
  modelLabel: string;
  role: string;
  raceId: string;
  date: string;
  cutoff: string;
  evaluatedAt: string;
  verdict: AptitudeVerdict;
  policy: AptitudePolicy;
  buy: boolean;
  decisionReason: AptitudeDecisionReason;
  aptitudeScore: number;
  expectedCappedRoi: number;
  threshold: number | null;
  confidence: AptitudeConfidence;
  summaryReason: string;
  matchedStrengths: ConditionEvidence[];
  matchedWeaknesses: ConditionEvidence[];
  matchedConditions: ConditionEvidence[];
  prediction: ModelPredictionSnapshot;
}

export interface ConsensusTicket {
  combination: string;
  modelCount: number;
  models: string[];
  avgProbability: number | null;
}

export interface RaceAptitudeInspection {
  version: typeof APTITUDE_VERSION;
  inspectedAt: string;
  policy: AptitudePolicy;
  race: {
    id: string;
    date: string;
    venue: string;
    venueName: string;
    number: number;
    cutoff: string | null;
    entries: { boat: number; name: string; grade: string | null }[];
    hasCompleteExhibition: boolean;
    exhibitionScenario: string;
    exhibitionOrder: string | null;
  };
  raceConditions: ConditionTag[];
  models: ModelRaceAptitude[];
  suitableModels: ModelRaceAptitude[];
  comparison: {
    totalModels: number;
    suitableCount: number;
    neutralCount: number;
    unsuitableCount: number;
    buyCount: number;
    consensusTickets: ConsensusTicket[];
    top1BoatVotes: { boat: number; count: number; models: string[] }[];
    pairwiseAgreement: {
      modelA: string;
      modelB: string;
      overlap: number;
      sharedTickets: string[];
    }[];
  };
}

/** 学習用の過去 out-of-sample 観測レコード（1レース × 1モデル）。 */
export interface ModelObservation {
  raceId: string;
  date: string;
  cutoff: string;
  at: string;
  modelId: string;
  tickets: string[];
  probability: number | null;
  distribution: { combination: string; probability: number }[] | null;
  nativeAllowed: boolean;
  conditions: ConditionTag[];
  /** 結果（未確定またはリーク除外時は null） */
  outcome: {
    payout: number;
    refund: number;
    net: number;
    hit: boolean;
    normal: boolean;
    order: string | null;
    logLoss: number | null;
  } | null;
}

/** 反実仮想検証のために全レース（採用・見送り両方）で保存するレコード。 */
export interface AptitudeResearchRecord {
  version: typeof APTITUDE_VERSION;
  raceId: string;
  date: string;
  cutoff: string;
  at: string;
  modelId: string;
  verdict: AptitudeVerdict;
  aptitudeScore: number;
  expectedCappedRoi: number;
  confidence: AptitudeConfidence;
  summaryReason: string;
  matchedStrengthKeys: string[];
  matchedWeaknessKeys: string[];
  conditionKeys: string[];
  tickets: string[];
  probability: number | null;
  top1Boat: number | null;
  top5?: { combination: string; probability: number }[];
  nativeAllowed: boolean;
  policyDecisions: Record<AptitudePolicy, { buy: boolean; reason: AptitudeDecisionReason; threshold: number | null }>;
}

export interface GroupPerformanceSummary {
  count: number;
  settled: number;
  normal: number;
  hits: number;
  hitRate: number | null;
  hitRate95: [number, number] | null;
  stake: number;
  payout: number;
  refund: number;
  net: number;
  roi: number | null;
  roiDayBootstrap95: [number, number] | null;
  trimmedNet: number;
  trimmedRoi: number | null;
  logLoss: number | null;
}

export interface SelectionValidityReport {
  modelId: string;
  policy: AptitudePolicy;
  adopted: GroupPerformanceSummary;
  skipped: GroupPerformanceSummary;
  unsuitableSkipped: GroupPerformanceSummary;
  roiLift: number | null;
  roiLiftBootstrap95: [number, number] | null;
  trimmedRoiLift: number | null;
  hitRateLift: number | null;
  logLossDiff: number | null;
  avoidedLossYen: number;
  scoreQuintiles: {
    quintile: number;
    minScore: number;
    maxScore: number;
    settled: number;
    hits: number;
    hitRate: number | null;
    roi: number | null;
    trimmedRoi: number | null;
    net: number;
  }[];
}
