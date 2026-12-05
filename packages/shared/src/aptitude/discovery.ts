/**
 * モデル別の得意条件・苦手条件を実データ（過去 out-of-sample 予測）から網羅的に自動発見するエンジン。
 * 過剰適合を防ぐため、払戻上限キャップ、最大払戻除外、経験ベイズ縮小、時系列前後半一貫性、
 * 日ブロック検定＋Benjamini-Hochberg FDR補正を組み合わせる。
 */
import {
  APTITUDE_VERSION,
  DEFAULT_APTITUDE_CONFIG,
  type AptitudeClassification,
  type AptitudeConfig,
  type ConditionPerformance,
  type ModelAptitudeProfile,
  type ModelBaselineStats,
  type ModelObservation,
} from "./types";

export function wilsonInterval(hits: number, n: number): [number, number] | null {
  if (n <= 0) return null;
  const z = 1.959963984540054;
  const p = hits / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** 標準正規分布の相補誤差関数近似による両側p値。 */
export function twoSidedNormalPValue(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  // Abramowitz & Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t);
  const erfc = poly * Math.exp(-x * x);
  return Math.max(0, Math.min(1, erfc));
}

/** Benjamini-Hochberg FDR 補正（q値算出）。 */
export function benjaminiHochberg(pValues: readonly { key: string; p: number }[]): Map<string, number> {
  const m = pValues.length;
  const result = new Map<string, number>();
  if (m === 0) return result;
  const sorted = [...pValues].sort((a, b) => a.p - b.p || a.key.localeCompare(b.key));
  const rawQ = new Array<number>(m);
  for (let i = 0; i < m; i++) {
    rawQ[i] = Math.min(1, (sorted[i].p * m) / (i + 1));
  }
  // 後ろから単調非減少を強制
  for (let i = m - 2; i >= 0; i--) {
    rawQ[i] = Math.min(rawQ[i], rawQ[i + 1]);
  }
  for (let i = 0; i < m; i++) {
    result.set(sorted[i].key, rawQ[i]);
  }
  return result;
}

interface SettledRow {
  obs: ModelObservation;
  payout: number;
  refund: number;
  net: number;
  hit: boolean;
  normal: boolean;
  logLoss: number | null;
  cappedReturn: number; // (min(payout, cap) + refund) / 200
}

function toSettledRows(observations: readonly ModelObservation[], payoutCapYen: number): SettledRow[] {
  const rows: SettledRow[] = [];
  for (const obs of observations) {
    if (!obs.outcome || !obs.tickets.length) continue;
    const cappedPayout = Math.min(obs.outcome.payout, payoutCapYen);
    rows.push({
      obs,
      payout: obs.outcome.payout,
      refund: obs.outcome.refund,
      net: obs.outcome.net,
      hit: obs.outcome.hit,
      normal: obs.outcome.normal,
      logLoss: obs.outcome.logLoss,
      cappedReturn: (cappedPayout + obs.outcome.refund) / 200,
    });
  }
  return rows.sort((a, b) => a.obs.date.localeCompare(b.obs.date) || a.obs.raceId.localeCompare(b.obs.raceId));
}

function computeTrimmedRoi(rows: readonly SettledRow[]): number | null {
  if (rows.length <= 1) return null;
  let totalReturn = 0;
  let maxPayout = 0;
  for (const r of rows) {
    totalReturn += r.payout + r.refund;
    if (r.payout > maxPayout) maxPayout = r.payout;
  }
  return (totalReturn - maxPayout) / (rows.length * 200);
}

function computeBaseline(rows: readonly SettledRow[]): ModelBaselineStats {
  const settled = rows.length;
  const normalRows = rows.filter((r) => r.normal);
  const hits = normalRows.filter((r) => r.hit).length;
  const stake = settled * 200;
  const totalReturn = rows.reduce((s, r) => s + r.payout + r.refund, 0);
  const cappedSum = rows.reduce((s, r) => s + r.cappedReturn, 0);
  const llRows = normalRows.filter((r) => r.logLoss !== null);
  return {
    settled,
    normal: normalRows.length,
    hits,
    hitRate: normalRows.length ? hits / normalRows.length : null,
    roi: stake > 0 ? totalReturn / stake : null,
    trimmedRoi: computeTrimmedRoi(rows),
    cappedRoi: settled > 0 ? cappedSum / settled : 0.75,
    logLoss: llRows.length ? llRows.reduce((s, r) => s + r.logLoss!, 0) / llRows.length : null,
  };
}

/**
 * あるモデルの過去 out-of-sample 観測から、全条件の得意/苦手プロファイルを構築する。
 * 呼び出し側で `obs.date < asOfDate`（かつ当日開始前に確定した結果）のみを渡すこと。
 */
export function buildModelAptitudeProfile(
  modelId: string,
  modelLabel: string,
  role: string,
  asOfDate: string,
  observations: readonly ModelObservation[],
  config: AptitudeConfig = DEFAULT_APTITUDE_CONFIG,
  historicalScores: readonly number[] = [],
): ModelAptitudeProfile {
  const rows = toSettledRows(observations, config.payoutCapYen);
  const baseline = computeBaseline(rows);

  // 条件キーごとにグループ化
  const byKey = new Map<string, { axis: string; label: string; order: 1 | 2; rows: SettledRow[] }>();
  for (const r of rows) {
    for (const c of r.obs.conditions) {
      let bucket = byKey.get(c.key);
      if (!bucket) {
        bucket = { axis: c.axis, label: c.label, order: c.order, rows: [] };
        byKey.set(c.key, bucket);
      }
      bucket.rows.push(r);
    }
  }

  const rawConditions: ConditionPerformance[] = [];
  const pEntries: { key: string; p: number }[] = [];

  for (const [key, group] of byKey.entries()) {
    const gRows = group.rows;
    const settled = gRows.length;
    const minN = group.order === 1 ? config.minSamplesOrder1 : config.minSamplesOrder2;
    const priorW = group.order === 1 ? config.priorWeightOrder1 : config.priorWeightOrder2;

    const normalRows = gRows.filter((r) => r.normal);
    const hits = normalRows.filter((r) => r.hit).length;
    const hitRate = normalRows.length ? hits / normalRows.length : null;
    const stake = settled * 200;
    const payout = gRows.reduce((s, r) => s + r.payout, 0);
    const refund = gRows.reduce((s, r) => s + r.refund, 0);
    const net = payout + refund - stake;
    const roi = stake > 0 ? (payout + refund) / stake : null;
    const roiDiff = roi !== null && baseline.roi !== null ? roi - baseline.roi : null;

    const trimmedRoi = computeTrimmedRoi(gRows);
    const trimmedRoiDiff =
      trimmedRoi !== null && baseline.trimmedRoi !== null ? trimmedRoi - baseline.trimmedRoi : null;

    const cappedSum = gRows.reduce((s, r) => s + r.cappedReturn, 0);
    const cappedRoi = settled > 0 ? cappedSum / settled : null;
    const cappedRoiDiff = cappedRoi !== null ? cappedRoi - baseline.cappedRoi : null;

    // 経験ベイズ縮小（キャップ済みリターンをベースラインへ縮小）
    const shrunkRoi = (cappedSum + priorW * baseline.cappedRoi) / (settled + priorW);
    const shrunkEdge = shrunkRoi - baseline.cappedRoi;

    const baseHitRate = baseline.hitRate ?? 0;
    const shrunkHitRate = (hits + priorW * baseHitRate) / (normalRows.length + priorW);
    const shrunkHitRateDiff = shrunkHitRate - baseHitRate;

    const llRows = normalRows.filter((r) => r.logLoss !== null);
    const logLoss = llRows.length ? llRows.reduce((s, r) => s + r.logLoss!, 0) / llRows.length : null;
    const logLossDiff = logLoss !== null && baseline.logLoss !== null ? logLoss - baseline.logLoss : null;

    // 時系列前半・後半の一貫性（キャップ済みROIのベース比差分）
    let firstHalfRoiDiff: number | null = null;
    let secondHalfRoiDiff: number | null = null;
    let periodConsistent = false;
    if (settled >= 10) {
      const mid = Math.floor(settled / 2);
      const first = gRows.slice(0, mid);
      const second = gRows.slice(mid);
      const fRoi = first.reduce((s, r) => s + r.cappedReturn, 0) / first.length;
      const sRoi = second.reduce((s, r) => s + r.cappedReturn, 0) / second.length;
      firstHalfRoiDiff = fRoi - baseline.cappedRoi;
      secondHalfRoiDiff = sRoi - baseline.cappedRoi;
      periodConsistent =
        (firstHalfRoiDiff > 0 && secondHalfRoiDiff > 0) ||
        (firstHalfRoiDiff < 0 && secondHalfRoiDiff < 0);
    }

    // 日ブロック検定（日別の超過キャップリターン平均）
    const byDay = new Map<string, { sum: number; n: number }>();
    for (const r of gRows) {
      const cur = byDay.get(r.obs.date) ?? { sum: 0, n: 0 };
      cur.sum += r.cappedReturn - baseline.cappedRoi;
      cur.n += 1;
      byDay.set(r.obs.date, cur);
    }
    const dayMeans = [...byDay.values()].map((d) => d.sum / d.n);
    const dayCount = dayMeans.length;
    let dayZScore: number | null = null;
    let pValue: number | null = null;
    if (dayCount >= 5) {
      const mean = dayMeans.reduce((s, v) => s + v, 0) / dayCount;
      const variance = dayMeans.reduce((s, v) => s + (v - mean) ** 2, 0) / (dayCount - 1);
      const se = Math.sqrt(variance / dayCount);
      if (se > 1e-9) {
        dayZScore = mean / se;
        pValue = twoSidedNormalPValue(dayZScore);
      }
    }

    if (settled >= minN && pValue !== null) {
      pEntries.push({ key, p: pValue });
    }

    const reliability = settled / (settled + priorW);
    rawConditions.push({
      key,
      axis: group.axis,
      label: group.label,
      order: group.order,
      settled,
      normal: normalRows.length,
      hits,
      hitRate,
      hitRate95: wilsonInterval(hits, normalRows.length),
      stake,
      payout,
      refund,
      net,
      roi,
      roiDiff,
      trimmedRoi,
      trimmedRoiDiff,
      cappedRoi,
      cappedRoiDiff,
      shrunkRoi,
      shrunkEdge,
      shrunkHitRateDiff,
      logLoss,
      logLossDiff,
      firstHalfRoiDiff,
      secondHalfRoiDiff,
      periodConsistent,
      dayCount,
      dayZScore,
      pValue,
      fdrQValue: null,
      classification: "insufficient",
      reliability,
    });
  }

  const qMap = benjaminiHochberg(pEntries);
  const conditions: Record<string, ConditionPerformance> = {};
  const strengths: ConditionPerformance[] = [];
  const weaknesses: ConditionPerformance[] = [];

  for (const c of rawConditions) {
    const minN = c.order === 1 ? config.minSamplesOrder1 : config.minSamplesOrder2;
    c.fdrQValue = qMap.get(c.key) ?? null;

    let classification: AptitudeClassification = "neutral";
    if (c.settled < minN) {
      classification = "insufficient";
    } else if (
      c.shrunkEdge >= config.edgeThreshold &&
      (c.trimmedRoiDiff ?? 0) > 0 &&
      c.periodConsistent
    ) {
      classification = "strength";
    } else if (
      c.shrunkEdge <= -config.edgeThreshold &&
      (c.trimmedRoiDiff ?? 0) < 0 &&
      c.periodConsistent
    ) {
      classification = "weakness";
    }
    c.classification = classification;
    conditions[c.key] = c;
    if (classification === "strength") strengths.push(c);
    if (classification === "weakness") weaknesses.push(c);
  }

  strengths.sort((a, b) => b.shrunkEdge - a.shrunkEdge || b.settled - a.settled);
  weaknesses.sort((a, b) => a.shrunkEdge - b.shrunkEdge || b.settled - a.settled);

  return {
    version: APTITUDE_VERSION,
    modelId,
    modelLabel,
    role,
    asOfDate,
    trainingRaces: rows.length,
    baseline,
    conditions,
    strengths,
    weaknesses,
    historicalScores: [...historicalScores].sort((a, b) => a - b),
  };
}

export interface DiscoveryPersistenceResult {
  modelId: string;
  discoveryRaces: number;
  validationRaces: number;
  discoveredStrengths: number;
  validatedStrengthsPositive: number;
  strengthPersistenceRate: number | null;
  discoveredWeaknesses: number;
  validatedWeaknessesNegative: number;
  weaknessPersistenceRate: number | null;
  details: {
    key: string;
    label: string;
    discoveredClass: "strength" | "weakness";
    discoveryN: number;
    discoveryRoiDiff: number | null;
    discoveryShrunkEdge: number;
    validationN: number;
    validationRoiDiff: number | null;
    validationCappedRoiDiff: number | null;
    persisted: boolean;
  }[];
}

/**
 * 前半期間で自動発見した得意/苦手条件が、独立した後続期間でどれだけ再現したかを定量評価する。
 */
export function evaluateDiscoveryPersistence(
  discoveryProfile: ModelAptitudeProfile,
  validationObservations: readonly ModelObservation[],
  config: AptitudeConfig = DEFAULT_APTITUDE_CONFIG,
): DiscoveryPersistenceResult {
  const valProfile = buildModelAptitudeProfile(
    discoveryProfile.modelId,
    discoveryProfile.modelLabel,
    discoveryProfile.role,
    "9999-12-31",
    validationObservations,
    config,
  );

  const details: DiscoveryPersistenceResult["details"] = [];
  let strTotal = 0;
  let strPersisted = 0;
  let weakTotal = 0;
  let weakPersisted = 0;

  for (const c of [...discoveryProfile.strengths, ...discoveryProfile.weaknesses]) {
    const cls = c.classification as "strength" | "weakness";
    const val = valProfile.conditions[c.key];
    const valN = val?.settled ?? 0;
    if (valN < 10) continue; // 検証期間に出現が極端に少ない条件は分母外
    const valDiff = val?.cappedRoiDiff ?? null;
    const persisted = cls === "strength" ? (valDiff !== null && valDiff > 0) : (valDiff !== null && valDiff < 0);
    if (cls === "strength") {
      strTotal++;
      if (persisted) strPersisted++;
    } else {
      weakTotal++;
      if (persisted) weakPersisted++;
    }
    details.push({
      key: c.key,
      label: c.label,
      discoveredClass: cls,
      discoveryN: c.settled,
      discoveryRoiDiff: c.roiDiff,
      discoveryShrunkEdge: c.shrunkEdge,
      validationN: valN,
      validationRoiDiff: val?.roiDiff ?? null,
      validationCappedRoiDiff: valDiff,
      persisted,
    });
  }

  return {
    modelId: discoveryProfile.modelId,
    discoveryRaces: discoveryProfile.trainingRaces,
    validationRaces: valProfile.trainingRaces,
    discoveredStrengths: strTotal,
    validatedStrengthsPositive: strPersisted,
    strengthPersistenceRate: strTotal > 0 ? strPersisted / strTotal : null,
    discoveredWeaknesses: weakTotal,
    validatedWeaknessesNegative: weakPersisted,
    weaknessPersistenceRate: weakTotal > 0 ? weakPersisted / weakTotal : null,
    details,
  };
}
