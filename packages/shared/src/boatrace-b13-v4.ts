// B13v4: 場別特性・艇間相互作用・展開遷移（1着→2着スジ/壁）・段階別（1着/2着/3着）Plackett–Luce モデル。
// データリーク防止のため、場別イン強度などの事前統計は必ず訓練データ（発走前・評価日前確定）のみから算出する。
import { BOATS, type BoatRecord } from "./boatrace";
import {
  analyzeExhibitionTendency,
  B13V2_CONFIG,
  B13V3EX_FEATURE_NAMES,
  buildV3ExFeatureMatrix,
  computeNorm,
  fitB13V2NoEx,
  predictB13V2,
  type B13V2FittedModel,
  type B13V2NormStats,
  type B13V2RaceFeatures,
  type ExhibitionScenario,
} from "./boatrace-b13-v2";

export const B13V4_VERSION = "b13-stage-interaction-pl-v4" as const;
export const B13ENS_VERSION = "b13-ens-v3ex-v4" as const;

export const B13V4_STAGE1_EXTRA_NAMES = [
  "venue_b1_diff",
  "rel_time_to_inner",
  "rel_time_to_outer",
  "rel_grade_to_inner",
  "wall2_weak_attack",
  "c1_weak_x_inner",
] as const;

export const B13V4_STAGE2_NAMES = [
  "s2_lane_2",
  "s2_lane_3",
  "s2_lane_4",
  "s2_lane_5",
  "s2_lane_6",
  "s2_grade",
  "s2_time_z",
  "s2_ex_course_2",
  "s2_ex_course_3",
  "s2_ex_course_4",
  "s2_ex_course_5",
  "s2_ex_course_6",
  "tr_c1_is_1_c2_2",
  "tr_c1_is_1_c2_3",
  "tr_c1_is_1_c2_4",
  "tr_c1_is_1_c2_5",
  "tr_c1_2_to_c2_1",
  "tr_c1_3_to_c2_1",
  "tr_c1_4p_to_c2_1",
  "tr_suji_adj",
  "tr_suji_plus2",
  "tr_inner_crushed",
] as const;

export const B13V4_STAGE3_NAMES = [
  "s3_lane_2",
  "s3_lane_3",
  "s3_lane_4",
  "s3_lane_5",
  "s3_lane_6",
  "s3_grade",
  "s3_time_z",
] as const;

export interface B13V4VenueStats {
  globalB1Rate: number;
  venueB1Diff: Record<string, number>;
}

export interface B13V4FittedModel {
  version: typeof B13V4_VERSION;
  trainingCount: number;
  norm: B13V2NormStats;
  venueStats: B13V4VenueStats;
  w1: number[];
  w2: number[];
  w3: number[];
  noExModel: B13V2FittedModel;
}

export const S1_BASE_DIM = B13V3EX_FEATURE_NAMES.length; // 31
export const S1_DIM = S1_BASE_DIM + B13V4_STAGE1_EXTRA_NAMES.length; // 37
export const S2_OFFSET_DIM = 12; // s2_lane_2..6 (5) + s2_grade (1) + s2_time_z (1) + s2_ex_course_2..6 (5)
export const S2_TRANS_DIM = 10; // tr_* (10)
export const S2_DIM = S2_OFFSET_DIM + S2_TRANS_DIM; // 22
export const S3_DIM = B13V4_STAGE3_NAMES.length; // 7

const WALL2_CONTRAST = [-0.45, -0.45, 0.45, 0.45, 0, 0] as const;
const C1_WEAK_CONTRAST = [-1.0, 0.35, 0.3, 0.2, 0.15, 0] as const;

export function computeVenueStats(
  samples: readonly { race: BoatRecord; order: readonly number[] }[],
): B13V4VenueStats {
  let total = 0;
  let totalB1 = 0;
  const byVenue = new Map<string, { n: number; b1: number }>();
  for (const s of samples) {
    total++;
    const b1 = Number(s.order[0] === 1);
    totalB1 += b1;
    const cur = byVenue.get(s.race.venue) ?? { n: 0, b1: 0 };
    cur.n++;
    cur.b1 += b1;
    byVenue.set(s.race.venue, cur);
  }
  const globalB1Rate = total > 0 ? totalB1 / total : 0.55;
  const priorWeight = 40;
  const venueB1Diff: Record<string, number> = {};
  for (const [v, st] of byVenue.entries()) {
    const smoothed = (st.b1 + priorWeight * globalB1Rate) / (st.n + priorWeight);
    venueB1Diff[v] = (smoothed - globalB1Rate) / 0.08;
  }
  return { globalB1Rate, venueB1Diff };
}

export function buildStage1Matrix(
  venue: string,
  feat: B13V2RaceFeatures,
  norm: B13V2NormStats,
  venueStats: B13V4VenueStats,
): number[][] {
  const base = buildV3ExFeatureMatrix(feat, norm);
  const gPoints = feat.hasAllGrades ? (feat.gradePoints as number[]) : [2.5, 2.5, 2.5, 2.5, 2.5, 2.5];
  const courses = feat.exhibitionCourses ?? [1, 2, 3, 4, 5, 6];
  const timeZ = feat.timeZ;
  const ranks = feat.timeRanks ?? [null, null, null, null, null, null];
  const sts = feat.exhibitionSTs ?? [null, null, null, null, null, null];

  // コース番号(1..6) -> 艇インデックス(0..5)
  const courseToIdx = new Array<number>(7).fill(-1);
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    if (c !== null && c >= 1 && c <= 6) courseToIdx[c] = i;
  }

  const vDiff = venueStats.venueB1Diff[venue] ?? 0;

  const c2Idx = courseToIdx[2];
  const wall2Weak =
    c2Idx >= 0 &&
    gPoints[c2Idx] <= 1.5 &&
    ((ranks[c2Idx] !== null && ranks[c2Idx]! >= 4) || (sts[c2Idx] !== null && sts[c2Idx]! >= 0.18))
      ? 1
      : 0;

  const c1Idx = courseToIdx[1];
  const c1Weak =
    c1Idx >= 0 &&
    ((ranks[c1Idx] !== null && ranks[c1Idx]! >= 4) || (sts[c1Idx] !== null && sts[c1Idx]! >= 0.18))
      ? 1
      : 0;

  return BOATS.map((boat, i) => {
    const row = new Array<number>(S1_DIM).fill(0);
    for (let k = 0; k < S1_BASE_DIM; k++) row[k] = base[i][k];

    const c = courses[i] ?? boat;
    const innerIdx = c >= 2 ? courseToIdx[c - 1] : -1;
    const outerIdx = c <= 5 ? courseToIdx[c + 1] : -1;
    const myTz = timeZ[i];
    const inTz = innerIdx >= 0 ? timeZ[innerIdx] : null;
    const outTz = outerIdx >= 0 ? timeZ[outerIdx] : null;

    row[S1_BASE_DIM + 0] = vDiff * B13V2_CONFIG.b1FocusContrast[i];
    row[S1_BASE_DIM + 1] = myTz !== null && inTz !== null ? inTz - myTz : 0;
    row[S1_BASE_DIM + 2] = myTz !== null && outTz !== null ? outTz - myTz : 0;
    row[S1_BASE_DIM + 3] = innerIdx >= 0 ? gPoints[i] - gPoints[innerIdx] : 0;
    row[S1_BASE_DIM + 4] = wall2Weak * WALL2_CONTRAST[i];
    row[S1_BASE_DIM + 5] = c1Weak * C1_WEAK_CONTRAST[i];
    return row;
  });
}

export function buildStage2OffsetMatrix(feat: B13V2RaceFeatures): number[][] {
  const gPoints = feat.hasAllGrades ? (feat.gradePoints as number[]) : [2.5, 2.5, 2.5, 2.5, 2.5, 2.5];
  const gMean = gPoints.reduce((a, b) => a + b, 0) / 6;
  const courses = feat.exhibitionCourses ?? [1, 2, 3, 4, 5, 6];
  return BOATS.map((boat, i) => {
    const row = new Array<number>(S2_OFFSET_DIM).fill(0);
    if (boat >= 2) row[boat - 2] = 1;
    row[5] = gPoints[i] - gMean;
    row[6] = feat.timeZ[i] ?? 0;
    const c = courses[i] ?? boat;
    if (c >= 2 && c <= 6) row[7 + (c - 2)] = 1;
    return row;
  });
}

export function buildStage3Matrix(feat: B13V2RaceFeatures): number[][] {
  const gPoints = feat.hasAllGrades ? (feat.gradePoints as number[]) : [2.5, 2.5, 2.5, 2.5, 2.5, 2.5];
  const gMean = gPoints.reduce((a, b) => a + b, 0) / 6;
  return BOATS.map((boat, i) => {
    const row = new Array<number>(S3_DIM).fill(0);
    if (boat >= 2) row[boat - 2] = 1;
    row[5] = gPoints[i] - gMean;
    row[6] = feat.timeZ[i] ?? 0;
    return row;
  });
}

/** 1着艇の展示コース c1 と 2着候補艇の展示コース c2 に対する展開遷移スコアを加算する。 */
export function addTransitionScore(c1: number, c2: number, w2: Float64Array | readonly number[], offset = S2_OFFSET_DIM): number {
  let s = 0;
  if (c1 === 1) {
    if (c2 === 2) s += w2[offset + 0];
    else if (c2 === 3) s += w2[offset + 1];
    else if (c2 === 4) s += w2[offset + 2];
    else if (c2 === 5) s += w2[offset + 3];
  } else {
    if (c2 === 1) {
      if (c1 === 2) s += w2[offset + 4];
      else if (c1 === 3) s += w2[offset + 5];
      else s += w2[offset + 6];
    }
    if (c2 === c1 + 1) s += w2[offset + 7];
    if (c2 === c1 + 2) s += w2[offset + 8];
    if (c1 >= 3 && c2 >= 2 && c2 < c1) s += w2[offset + 9];
  }
  return s;
}

export function addTransitionGrad(c1: number, c2: number, coef: number, g2: Float64Array, offset = S2_OFFSET_DIM) {
  if (c1 === 1) {
    if (c2 === 2) g2[offset + 0] += coef;
    else if (c2 === 3) g2[offset + 1] += coef;
    else if (c2 === 4) g2[offset + 2] += coef;
    else if (c2 === 5) g2[offset + 3] += coef;
  } else {
    if (c2 === 1) {
      if (c1 === 2) g2[offset + 4] += coef;
      else if (c1 === 3) g2[offset + 5] += coef;
      else g2[offset + 6] += coef;
    }
    if (c2 === c1 + 1) g2[offset + 7] += coef;
    if (c2 === c1 + 2) g2[offset + 8] += coef;
    if (c1 >= 3 && c2 >= 2 && c2 < c1) g2[offset + 9] += coef;
  }
}

export function toSparse(mat: number[][]) {
  return mat.map((row) => {
    const idx: number[] = [];
    const val: number[] = [];
    for (let k = 0; k < row.length; k++) {
      if (row[k] !== 0) {
        idx.push(k);
        val.push(row[k]);
      }
    }
    return { idx, val };
  });
}

export function fitB13V4(
  samples: readonly { race: BoatRecord; features: B13V2RaceFeatures; order: readonly number[] }[],
): B13V4FittedModel | null {
  if (!samples.length) return null;
  const noExModel = fitB13V2NoEx(samples.map((s) => ({ features: s.features, order: s.order })));
  if (!noExModel) return null;

  const norm = computeNorm(samples.map((s) => s.features));
  const venueStats = computeVenueStats(samples);

  const sparse = samples.map((s) => ({
    s1: toSparse(buildStage1Matrix(s.race.venue, s.features, norm, venueStats)),
    s2: toSparse(buildStage2OffsetMatrix(s.features)),
    s3: toSparse(buildStage3Matrix(s.features)),
    courses: s.features.exhibitionCourses ?? [1, 2, 3, 4, 5, 6],
    o0: s.order[0] - 1,
    o1: s.order[1] - 1,
    o2: s.order[2] - 1,
  }));

  const w1 = new Float64Array(S1_DIM);
  const w2 = new Float64Array(S2_DIM);
  const w3 = new Float64Array(S3_DIM);
  const g1 = new Float64Array(S1_DIM);
  const g2 = new Float64Array(S2_DIM);
  const g3 = new Float64Array(S3_DIM);
  const sc1 = new Float64Array(6);
  const sc2 = new Float64Array(6);
  const sc3 = new Float64Array(6);
  const exps = new Float64Array(6);

  const n = sparse.length;
  const iters = 450;
  const step1 = 0.08;
  const step23 = 0.20;
  const l2StageOffset = 0.06;

  for (let it = 0; it < iters; it++) {
    g1.fill(0);
    g2.fill(0);
    g3.fill(0);

    for (let sIdx = 0; sIdx < n; sIdx++) {
      const { s1, s2, s3, courses, o0, o1, o2 } = sparse[sIdx];
      for (let i = 0; i < 6; i++) {
        let sum1 = 0;
        const r1 = s1[i];
        for (let j = 0; j < r1.idx.length; j++) sum1 += w1[r1.idx[j]] * r1.val[j];
        sc1[i] = sum1;
      }

      // Stage 1: 1st place
      {
        let max = -Infinity;
        for (let i = 0; i < 6; i++) if (sc1[i] > max) max = sc1[i];
        let sumExp = 0;
        for (let i = 0; i < 6; i++) {
          const e = Math.exp(sc1[i] - max);
          exps[i] = e;
          sumExp += e;
        }
        const inv = 1 / sumExp;
        for (let i = 0; i < 6; i++) {
          const coef = (i === o0 ? 1 : 0) - exps[i] * inv;
          const r1 = s1[i];
          for (let j = 0; j < r1.idx.length; j++) g1[r1.idx[j]] += coef * r1.val[j];
        }
      }

      // Stage 2: 2nd place given o0
      {
        const c1 = courses[o0] ?? o0 + 1;
        let max = -Infinity;
        for (let i = 0; i < 6; i++) {
          if (i === o0) continue;
          let sum2 = sc1[i];
          const r2 = s2[i];
          for (let j = 0; j < r2.idx.length; j++) sum2 += w2[r2.idx[j]] * r2.val[j];
          sum2 += addTransitionScore(c1, courses[i] ?? i + 1, w2);
          sc2[i] = sum2;
          if (sum2 > max) max = sum2;
        }
        let sumExp = 0;
        for (let i = 0; i < 6; i++) {
          if (i === o0) continue;
          const e = Math.exp(sc2[i] - max);
          exps[i] = e;
          sumExp += e;
        }
        const inv = 1 / sumExp;
        for (let i = 0; i < 6; i++) {
          if (i === o0) continue;
          const coef = (i === o1 ? 1 : 0) - exps[i] * inv;
          const r1 = s1[i];
          for (let j = 0; j < r1.idx.length; j++) g1[r1.idx[j]] += coef * r1.val[j];
          const r2 = s2[i];
          for (let j = 0; j < r2.idx.length; j++) g2[r2.idx[j]] += coef * r2.val[j];
          addTransitionGrad(c1, courses[i] ?? i + 1, coef, g2);
        }
      }

      // Stage 3: 3rd place given o0, o1
      {
        let max = -Infinity;
        for (let i = 0; i < 6; i++) {
          if (i === o0 || i === o1) continue;
          let sum3 = sc1[i];
          const r3 = s3[i];
          for (let j = 0; j < r3.idx.length; j++) sum3 += w3[r3.idx[j]] * r3.val[j];
          sc3[i] = sum3;
          if (sum3 > max) max = sum3;
        }
        let sumExp = 0;
        for (let i = 0; i < 6; i++) {
          if (i === o0 || i === o1) continue;
          const e = Math.exp(sc3[i] - max);
          exps[i] = e;
          sumExp += e;
        }
        const inv = 1 / sumExp;
        for (let i = 0; i < 6; i++) {
          if (i === o0 || i === o1) continue;
          const coef = (i === o2 ? 1 : 0) - exps[i] * inv;
          const r1 = s1[i];
          for (let j = 0; j < r1.idx.length; j++) g1[r1.idx[j]] += coef * r1.val[j];
          const r3 = s3[i];
          for (let j = 0; j < r3.idx.length; j++) g3[r3.idx[j]] += coef * r3.val[j];
        }
      }
    }

    for (let k = 0; k < S1_DIM; k++) {
      const reg = k < 6 ? B13V2_CONFIG.l2Intercept : B13V2_CONFIG.l2Feature;
      w1[k] += step1 * (g1[k] / n - reg * w1[k]);
    }
    for (let k = 0; k < S2_DIM; k++) {
      w2[k] += step23 * (g2[k] / n - l2StageOffset * w2[k]);
    }
    for (let k = 0; k < S3_DIM; k++) {
      w3[k] += step23 * (g3[k] / n - l2StageOffset * w3[k]);
    }
  }

  return {
    version: B13V4_VERSION,
    trainingCount: n,
    norm,
    venueStats,
    w1: Array.from(w1),
    w2: Array.from(w2),
    w3: Array.from(w3),
    noExModel,
  };
}

/** 段階別スコア（sc1, sc2Base, sc3）と2着展開遷移から全120通りの3連単確率分布を生成する。 */
export function computeThreeStageDistribution(
  sc1: readonly number[],
  sc2Base: readonly number[],
  sc3: readonly number[],
  courses: readonly (number | null)[],
  w2: Float64Array | readonly number[],
  transitionOffset = S2_OFFSET_DIM,
): { combination: string; probability: number }[] {
  const max1 = Math.max(...sc1);
  const exp1 = sc1.map((s) => Math.exp(s - max1));
  const sum1 = exp1.reduce((a, b) => a + b, 0);
  const p1 = exp1.map((e) => e / sum1);

  const distribution: { combination: string; probability: number }[] = [];

  for (let i1 = 0; i1 < 6; i1++) {
    const c1 = courses[i1] ?? i1 + 1;
    const sc2 = new Array<number>(6);
    let max2 = -Infinity;
    for (let j = 0; j < 6; j++) {
      if (j === i1) continue;
      const val = sc2Base[j] + addTransitionScore(c1, courses[j] ?? j + 1, w2, transitionOffset);
      sc2[j] = val;
      if (val > max2) max2 = val;
    }
    let sum2 = 0;
    const exp2 = new Array<number>(6).fill(0);
    for (let j = 0; j < 6; j++) {
      if (j === i1) continue;
      exp2[j] = Math.exp(sc2[j] - max2);
      sum2 += exp2[j];
    }

    for (let i2 = 0; i2 < 6; i2++) {
      if (i2 === i1) continue;
      const p12 = p1[i1] * (exp2[i2] / sum2);

      let max3 = -Infinity;
      for (let k = 0; k < 6; k++) {
        if (k !== i1 && k !== i2 && sc3[k] > max3) max3 = sc3[k];
      }
      let sum3 = 0;
      const exp3 = new Array<number>(6).fill(0);
      for (let k = 0; k < 6; k++) {
        if (k !== i1 && k !== i2) {
          exp3[k] = Math.exp(sc3[k] - max3);
          sum3 += exp3[k];
        }
      }

      for (let i3 = 0; i3 < 6; i3++) {
        if (i3 === i1 || i3 === i2) continue;
        distribution.push({
          combination: `${i1 + 1}-${i2 + 1}-${i3 + 1}`,
          probability: p12 * (exp3[i3] / sum3),
        });
      }
    }
  }

  distribution.sort((a, b) => b.probability - a.probability || a.combination.localeCompare(b.combination));
  return distribution;
}

export function predictB13V4(model: B13V4FittedModel, race: BoatRecord, features: B13V2RaceFeatures) {
  if (!features.hasCompleteExhibition) {
    // 展示欠損時は NoEx モデルを使用しつつ、場別イン強度のみ軽く反映するかそのまま NoEx を返す
    return predictB13V2(model.noExModel, features);
  }

  const m1 = buildStage1Matrix(race.venue, features, model.norm, model.venueStats);
  const m2 = buildStage2OffsetMatrix(features);
  const m3 = buildStage3Matrix(features);
  const courses = features.exhibitionCourses ?? [1, 2, 3, 4, 5, 6];

  const sc1 = m1.map((row) => row.reduce((s, v, k) => s + v * model.w1[k], 0));
  const sc2Base = m2.map((row, i) => sc1[i] + row.reduce((s, v, k) => s + v * model.w2[k], 0));
  const sc3 = m3.map((row, i) => sc1[i] + row.reduce((s, v, k) => s + v * model.w3[k], 0));

  return { distribution: computeThreeStageDistribution(sc1, sc2Base, sc3, courses, model.w2) };
}

/** 1着最有力艇を固定し、その頭の中から確率上位2点を選ぶ（不足時は全体上位2点へフォールバック）。 */
export function pickHeadFixedTop2(
  distribution: readonly { combination: string; probability: number }[],
): string[] {
  if (!distribution.length) return [];
  const p1 = new Array<number>(7).fill(0);
  for (const d of distribution) {
    const head = Number(d.combination[0]);
    if (head >= 1 && head <= 6) p1[head] += d.probability;
  }
  const bestHead = BOATS.reduce((best, b) => (p1[b] > p1[best] ? b : best), 1);
  const headTickets = distribution.filter((d) => Number(d.combination[0]) === bestHead).slice(0, B13V2_CONFIG.ticketCount);
  if (headTickets.length === B13V2_CONFIG.ticketCount) {
    return headTickets.map((d) => d.combination);
  }
  return distribution.slice(0, B13V2_CONFIG.ticketCount).map((d) => d.combination);
}

/** 2つの3連単確率分布を加重平均して正規化済み分布を返す。 */
export function ensembleDistributions(
  distA: readonly { combination: string; probability: number }[],
  distB: readonly { combination: string; probability: number }[],
  weightA = 0.5,
): { combination: string; probability: number }[] {
  const weightB = 1 - weightA;
  const map = new Map<string, number>();
  for (const d of distA) map.set(d.combination, (map.get(d.combination) ?? 0) + d.probability * weightA);
  for (const d of distB) map.set(d.combination, (map.get(d.combination) ?? 0) + d.probability * weightB);
  const sum = [...map.values()].reduce((a, b) => a + b, 0) || 1;
  return [...map.entries()]
    .map(([combination, probability]) => ({ combination, probability: probability / sum }))
    .sort((a, b) => b.probability - a.probability || a.combination.localeCompare(b.combination));
}

export interface RacePredictabilityAssessment {
  score: number;
  top2ProbSum: number;
  p1Max: number;
  exScenario: ExhibitionScenario;
  venueB1Diff: number;
  boat1GradePt: number | null;
  tier: "high" | "medium" | "low";
  recommended: boolean;
  reasons: string[];
}

/** 発走前の展示傾向・場特性・1号艇級別・モデル確信度から「予測しやすさ・推奨購入」を評価する。 */
export function computeRacePredictability(
  _race: BoatRecord,
  features: B13V2RaceFeatures,
  distribution: readonly { combination: string; probability: number }[],
  venueB1Diff: number,
): RacePredictabilityAssessment {
  const p1 = new Array<number>(7).fill(0);
  for (const d of distribution) {
    const head = Number(d.combination[0]);
    if (head >= 1 && head <= 6) p1[head] += d.probability;
  }
  const bestHead = BOATS.reduce((best, b) => (p1[b] > p1[best] ? b : best), 1);
  const p1Max = p1[bestHead];
  const top2ProbSum = (distribution[0]?.probability ?? 0) + (distribution[1]?.probability ?? 0);

  const exTend = analyzeExhibitionTendency(features);
  const exScenario = exTend.scenario;
  const boat1GradePt = features.gradePoints[0] ?? null;

  const scenarioAdj =
    exScenario === "in_vulnerable"
      ? -0.04
      : exScenario === "outer_attack"
        ? -0.025
        : exScenario === "in_dominant"
          ? 0.01
          : 0;
  const gradeAdj = boat1GradePt !== null && boat1GradePt < 2 ? -0.04 : 0;
  const venueAdj = venueB1Diff * 0.015;
  const score = top2ProbSum + scenarioAdj + gradeAdj + venueAdj;

  const reasons: string[] = [];
  if (exScenario === "in_dominant") reasons.push("イン盤石展示");
  else if (exScenario === "in_vulnerable") reasons.push("イン弱気展示");
  else if (exScenario === "outer_attack") reasons.push("外枠伸び攻め警戒");
  else if (exScenario === "course_change") reasons.push("進入変化");
  if (boat1GradePt !== null && boat1GradePt < 2) reasons.push("1号艇B級");
  if (venueB1Diff > 0.5) reasons.push("高イン場");
  else if (venueB1Diff < -0.5) reasons.push("低イン場");
  if (top2ProbSum >= 0.13) reasons.push("上位2点集中");

  const tier: "high" | "medium" | "low" = score >= 0.135 ? "high" : score >= 0.105 ? "medium" : "low";
  const recommended = exScenario !== "in_vulnerable" && (boat1GradePt === null || boat1GradePt >= 2) && score >= 0.115;

  return {
    score,
    top2ProbSum,
    p1Max,
    exScenario,
    venueB1Diff,
    boat1GradePt,
    tier,
    recommended,
    reasons,
  };
}
