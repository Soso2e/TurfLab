// Hydro: そそさんの「ガッツ（他と比べて展示F.01〜.09に踏み込む艇は3着内に来やすい）」理論と
// 展示タイム相対評価を B13v4 の段階別 Plackett–Luce モデルへ組み込んだ候補モデル。
import { BOATS, type BoatRecord } from "./boatrace";
import {
  B13V2_CONFIG,
  computeNorm,
  fitB13V2NoEx,
  predictB13V2,
  type B13V2FittedModel,
  type B13V2NormStats,
  type B13V2RaceFeatures,
} from "./boatrace-b13-v2";
import {
  addTransitionGrad,
  addTransitionScore,
  buildStage1Matrix,
  buildStage2OffsetMatrix,
  buildStage3Matrix,
  computeThreeStageDistribution,
  computeVenueStats,
  S1_DIM,
  S2_DIM,
  S2_OFFSET_DIM,
  S3_DIM,
  toSparse,
  type B13V4VenueStats,
} from "./boatrace-b13-v4";

export const HYDRO_VERSION = "hydro-guts-pl-v2" as const;
export const HYDRO_ENS_VERSION = "hydro-ens-v1" as const;

export const HYDRO_STAGE1_EXTRA_NAMES = [
  "hydro_guts_shallow",
  "hydro_rel_guts",
  "hydro_guts_outer",
  "hydro_slow_st_a_grade",
  "hydro_slow_st_b_grade",
] as const;

export const HYDRO_STAGE2_EXTRA_NAMES = [
  "hydro_s2_guts_shallow",
  "hydro_s2_rel_guts",
  "hydro_s2_deep_f",
  "hydro_s2_time_rank1",
  "hydro_s2_slow_st_a_grade",
  "hydro_s2_slow_st_b_grade",
] as const;

export const HYDRO_STAGE3_EXTRA_NAMES = [
  "hydro_s3_guts_shallow",
  "hydro_s3_rel_guts",
  "hydro_s3_deep_f",
  "hydro_s3_time_rank1",
  "hydro_s3_slow_st_a_grade",
  "hydro_s3_slow_st_b_grade",
] as const;

export interface HydroGutsSignal {
  shallowF: number;
  deepF: number;
  relativeGuts: number;
  gutsOuter: number;
  timeRank1: number;
  slowStAGrade: number;
  slowStBGrade: number;
}

export interface HydroFittedModel {
  version: typeof HYDRO_VERSION;
  trainingCount: number;
  norm: B13V2NormStats;
  venueStats: B13V4VenueStats;
  w1: number[];
  w2: number[];
  w3: number[];
  noExModel: B13V2FittedModel;
}

const H_S1_DIM = S1_DIM + HYDRO_STAGE1_EXTRA_NAMES.length;
const H_S2_DIM = S2_DIM + HYDRO_STAGE2_EXTRA_NAMES.length;
const H_S3_DIM = S3_DIM + HYDRO_STAGE3_EXTRA_NAMES.length;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * 展示STとF情報から各艇の「ガッツ（浅〜中程度の展示Fで他艇より踏み込んでいる度合い）」を算出する。
 */
export function computeHydroGutsSignals(feat: B13V2RaceFeatures): HydroGutsSignal[] {
  const sts = feat.exhibitionSTs ?? [null, null, null, null, null, null];
  const courses = feat.exhibitionCourses ?? [1, 2, 3, 4, 5, 6];
  const ranks = feat.timeRanks ?? [null, null, null, null, null, null];
  const grades = feat.hasAllGrades ? (feat.gradePoints as number[]) : [2.5, 2.5, 2.5, 2.5, 2.5, 2.5];

  const validSts = sts.filter((s): s is number => s !== null && Number.isFinite(s));
  const totalSt = validSts.reduce((a, b) => a + b, 0);

  return BOATS.map((boat, i) => {
    const isF = feat.exhibitionF[i] === true;
    const depth = feat.exhibitionFDepth[i];
    const shallowF = isF && depth !== null && depth >= 0.01 && depth <= 0.09 ? 1 : 0;
    const deepF = isF && depth !== null && depth >= 0.10 ? 1 : 0;

    let relativeGuts = 0;
    const mySt = sts[i];
    if (shallowF === 1 && mySt !== null && Number.isFinite(mySt) && validSts.length >= 2) {
      const otherMean = (totalSt - mySt) / (validSts.length - 1);
      // 符号付きSTではFほど負に大きくなるため、otherMean - mySt が正で大きいほど周囲より踏み込んでいる
      relativeGuts = clamp((otherMean - mySt) / 0.10, 0, 2);
    }

    const course = courses[i] ?? boat;
    const gutsOuter = course >= 4 ? relativeGuts : 0;
    const timeRank1 = ranks[i] === 1 ? 1 : 0;
    const isSlowSt = mySt !== null && Number.isFinite(mySt) && mySt >= 0.20;
    const slowStAGrade = isSlowSt && grades[i] >= 3 ? 1 : 0;
    const slowStBGrade = isSlowSt && grades[i] <= 2 ? 1 : 0;

    return { shallowF, deepF, relativeGuts, gutsOuter, timeRank1, slowStAGrade, slowStBGrade };
  });
}

function buildHydroStage1Matrix(
  venue: string,
  feat: B13V2RaceFeatures,
  norm: B13V2NormStats,
  venueStats: B13V4VenueStats,
  guts: readonly HydroGutsSignal[],
): number[][] {
  const base = buildStage1Matrix(venue, feat, norm, venueStats);
  return base.map((row, i) => [
    ...row,
    guts[i].shallowF,
    guts[i].relativeGuts,
    guts[i].gutsOuter,
    guts[i].slowStAGrade,
    guts[i].slowStBGrade,
  ]);
}

function buildHydroStage2OffsetMatrix(feat: B13V2RaceFeatures, guts: readonly HydroGutsSignal[]): number[][] {
  const base = buildStage2OffsetMatrix(feat);
  // 展開遷移重み (S2_OFFSET_DIM..S2_DIM-1) の後ろに Hydro Stage2 特徴量を配置する
  return base.map((row, i) => {
    const out = new Array<number>(H_S2_DIM).fill(0);
    for (let k = 0; k < S2_OFFSET_DIM; k++) out[k] = row[k];
    out[S2_DIM + 0] = guts[i].shallowF;
    out[S2_DIM + 1] = guts[i].relativeGuts;
    out[S2_DIM + 2] = guts[i].deepF;
    out[S2_DIM + 3] = guts[i].timeRank1;
    out[S2_DIM + 4] = guts[i].slowStAGrade;
    out[S2_DIM + 5] = guts[i].slowStBGrade;
    return out;
  });
}

function buildHydroStage3Matrix(feat: B13V2RaceFeatures, guts: readonly HydroGutsSignal[]): number[][] {
  const base = buildStage3Matrix(feat);
  return base.map((row, i) => [
    ...row,
    guts[i].shallowF,
    guts[i].relativeGuts,
    guts[i].deepF,
    guts[i].timeRank1,
    guts[i].slowStAGrade,
    guts[i].slowStBGrade,
  ]);
}

/** 訓練サンプルから Hydro モデルを学習する。 */
export function fitHydro(
  samples: readonly { race: BoatRecord; features: B13V2RaceFeatures; order: readonly number[] }[],
  existingNoExModel?: B13V2FittedModel | null,
): HydroFittedModel | null {
  if (!samples.length) return null;
  const noExModel = existingNoExModel ?? fitB13V2NoEx(samples.map((s) => ({ features: s.features, order: s.order })));
  if (!noExModel) return null;

  const norm = computeNorm(samples.map((s) => s.features));
  const venueStats = computeVenueStats(samples);

  const sparse = samples.map((s) => {
    const guts = computeHydroGutsSignals(s.features);
    return {
      s1: toSparse(buildHydroStage1Matrix(s.race.venue, s.features, norm, venueStats, guts)),
      s2: toSparse(buildHydroStage2OffsetMatrix(s.features, guts)),
      s3: toSparse(buildHydroStage3Matrix(s.features, guts)),
      courses: s.features.exhibitionCourses ?? [1, 2, 3, 4, 5, 6],
      o0: s.order[0] - 1,
      o1: s.order[1] - 1,
      o2: s.order[2] - 1,
    };
  });

  const w1 = new Float64Array(H_S1_DIM);
  const w2 = new Float64Array(H_S2_DIM);
  const w3 = new Float64Array(H_S3_DIM);
  const g1 = new Float64Array(H_S1_DIM);
  const g2 = new Float64Array(H_S2_DIM);
  const g3 = new Float64Array(H_S3_DIM);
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
          // 展開遷移スコア (offset = S2_OFFSET_DIM)
          sum2 += addTransitionScore(c1, courses[i] ?? i + 1, w2, S2_OFFSET_DIM);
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
          addTransitionGrad(c1, courses[i] ?? i + 1, coef, g2, S2_OFFSET_DIM);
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

    for (let k = 0; k < H_S1_DIM; k++) {
      const reg = k < 6 ? B13V2_CONFIG.l2Intercept : B13V2_CONFIG.l2Feature;
      w1[k] += step1 * (g1[k] / n - reg * w1[k]);
    }
    for (let k = 0; k < H_S2_DIM; k++) {
      w2[k] += step23 * (g2[k] / n - l2StageOffset * w2[k]);
    }
    for (let k = 0; k < H_S3_DIM; k++) {
      w3[k] += step23 * (g3[k] / n - l2StageOffset * w3[k]);
    }
  }

  return {
    version: HYDRO_VERSION,
    trainingCount: n,
    norm,
    venueStats,
    w1: Array.from(w1),
    w2: Array.from(w2),
    w3: Array.from(w3),
    noExModel,
  };
}

/** 学習済み Hydro モデルを用いて1レースの全120通り3連単確率分布を予測する。 */
export function predictHydro(model: HydroFittedModel, race: BoatRecord, features: B13V2RaceFeatures) {
  if (!features.hasCompleteExhibition) {
    return predictB13V2(model.noExModel, features);
  }

  const guts = computeHydroGutsSignals(features);
  const m1 = buildHydroStage1Matrix(race.venue, features, model.norm, model.venueStats, guts);
  const m2 = buildHydroStage2OffsetMatrix(features, guts);
  const m3 = buildHydroStage3Matrix(features, guts);
  const courses = features.exhibitionCourses ?? [1, 2, 3, 4, 5, 6];

  const sc1 = m1.map((row) => row.reduce((s, v, k) => s + v * model.w1[k], 0));
  const sc2Base = m2.map((row, i) => sc1[i] + row.reduce((s, v, k) => s + v * model.w2[k], 0));
  const sc3 = m3.map((row, i) => sc1[i] + row.reduce((s, v, k) => s + v * model.w3[k], 0));

  return {
    distribution: computeThreeStageDistribution(sc1, sc2Base, sc3, courses, model.w2, S2_OFFSET_DIM),
  };
}
