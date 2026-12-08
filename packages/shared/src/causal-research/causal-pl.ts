// CausalPL: 勝敗決定構造のリバースエンジニアリングに基づく3段階条件付き Plackett-Luce モデル。
// - mode="rich": 全国/当地勝率・2/3連率・平均ST・F持ち・モーター・ボート・体重・チルト・スリット圧力・2コース壁・4カド一撃・選手オンライン履歴・Hydroガッツ・全30通りコース遷移。
// - mode="base": 基本データ（級別・展示・場別イン/まくり強度・選手オンライン履歴・Hydroガッツ・全30通りコース遷移）のみで動作（実収集アーカイブ対応）。
// オッズ・人気は一切使用しない。
import {
  GRADE_POINTS,
  zscore,
  type CausalVenueStats,
  type RacerOnlineSnapshot,
  type RichBoatRace,
  type TrifectaDistribution,
} from "./types";

export type CausalPlMode = "rich" | "base";

const B1_CONTRAST = [5 / 6, -1 / 6, -1 / 6, -1 / 6, -1 / 6, -1 / 6] as const;
const WALL2_CONTRAST = [-0.45, -0.45, 0.45, 0.45, 0, 0] as const;
const C1_WEAK_CONTRAST = [-1.0, 0.35, 0.3, 0.2, 0.15, 0] as const;
const KADO4_CONTRAST = [-0.45, -0.2, -0.35, 0.7, 0.3, 0] as const;

// 30通りの順序付きコース遷移 (c1 in 1..6, c2 in 1..6, c1 != c2) -> 0..29
const TR_INDEX: number[][] = Array.from({ length: 7 }, () => new Array<number>(7).fill(0));
{
  let idx = 0;
  for (let c1 = 1; c1 <= 6; c1++) {
    for (let c2 = 1; c2 <= 6; c2++) {
      if (c1 !== c2) {
        TR_INDEX[c1][c2] = idx++;
      }
    }
  }
}

export function transitionIndex(c1: number, c2: number): number {
  if (c1 < 1 || c1 > 6 || c2 < 1 || c2 > 6 || c1 === c2) return 0;
  return TR_INDEX[c1][c2];
}

export function computeCausalVenueStats(races: readonly RichBoatRace[]): CausalVenueStats {
  let total = 0;
  let totB1 = 0;
  let totC34 = 0;
  const byVenue = new Map<string, { n: number; b1: number; c34: number }>();

  for (const r of races) {
    if (!r.outcome) continue;
    total++;
    const winBoat = r.outcome.order[0];
    const b1 = winBoat === 1 ? 1 : 0;
    const winCourse = r.exhibition?.courses[winBoat - 1] ?? winBoat;
    const c34 = winCourse === 3 || winCourse === 4 ? 1 : 0;
    totB1 += b1;
    totC34 += c34;
    const cur = byVenue.get(r.venue) ?? { n: 0, b1: 0, c34: 0 };
    cur.n++;
    cur.b1 += b1;
    cur.c34 += c34;
    byVenue.set(r.venue, cur);
  }

  const globalB1Rate = total > 0 ? totB1 / total : 0.55;
  const globalC34Rate = total > 0 ? totC34 / total : 0.23;
  const prior = 40;
  const venueB1Diff: Record<string, number> = {};
  const venueC34Diff: Record<string, number> = {};
  const venueB1Rate: Record<string, number> = {};

  for (const [v, st] of byVenue.entries()) {
    const smB1 = (st.b1 + prior * globalB1Rate) / (st.n + prior);
    const smC34 = (st.c34 + prior * globalC34Rate) / (st.n + prior);
    venueB1Rate[v] = smB1;
    venueB1Diff[v] = (smB1 - globalB1Rate) / 0.08;
    venueC34Diff[v] = (smC34 - globalC34Rate) / 0.06;
  }

  return { globalB1Rate, globalC34Rate, venueB1Diff, venueC34Diff, venueB1Rate };
}

interface SparseRow {
  idx: number[];
  val: number[];
}

function toSparse(mat: number[][]): SparseRow[] {
  return mat.map((row) => {
    const idx: number[] = [];
    const val: number[] = [];
    for (let k = 0; k < row.length; k++) {
      if (row[k] !== 0 && Number.isFinite(row[k])) {
        idx.push(k);
        val.push(row[k]);
      }
    }
    return { idx, val };
  });
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function rankAscending(arr: readonly number[]): number[] {
  const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(arr.length).fill(1);
  for (let r = 0; r < indexed.length; r++) {
    ranks[indexed[r].i] = r + 1;
  }
  return ranks;
}

export const CAUSAL_RICH_D1 = 42;
export const CAUSAL_RICH_D2 = 19;
export const CAUSAL_RICH_D3 = 16;

export const CAUSAL_BASE_D1 = 26;
export const CAUSAL_BASE_D2 = 15;
export const CAUSAL_BASE_D3 = 10;

export function buildCausalFeatureMatrices(
  race: Pick<RichBoatRace, "venue" | "entries" | "exhibition" | "hasRichRacelist">,
  online: readonly RacerOnlineSnapshot[],
  venueStats: CausalVenueStats,
  mode: CausalPlMode,
): { m1: number[][]; m2: number[][]; m3: number[][]; courses: number[] } {
  const ex = race.exhibition;
  const courses = ex?.courses ?? [1, 2, 3, 4, 5, 6];
  const gp = race.entries.map((e) => (e.grade ? GRADE_POINTS[e.grade] : 2.0));
  const gpMean = gp.reduce((a, b) => a + b, 0) / 6;
  const gpC = gp.map((v) => v - gpMean);

  const tm = ex?.times ?? [6.8, 6.8, 6.8, 6.8, 6.8, 6.8];
  const tmZ = zscore(tm).map((v) => -v); // 正=速い
  const tRanks = ex ? rankAscending(tm) : [3, 3, 3, 3, 3, 3];

  const rawSts = ex?.sts ?? [null, null, null, null, null, null];
  const validSts = rawSts.filter((s): s is number => s !== null && Number.isFinite(s));
  const stMean = validSts.length > 0 ? validSts.reduce((a, b) => a + b, 0) / validSts.length : 0.15;
  const stTot = validSts.reduce((a, b) => a + b, 0);
  const exStArr = rawSts.map((s) => (s !== null && Number.isFinite(s) ? s : stMean));

  const shallowF = new Array<number>(6).fill(0);
  const deepF = new Array<number>(6).fill(0);
  const relGuts = new Array<number>(6).fill(0);
  const slowA = new Array<number>(6).fill(0);
  const slowB = new Array<number>(6).fill(0);

  for (let i = 0; i < 6; i++) {
    const isF = ex?.isF[i] === true;
    const dep = ex?.fDepth[i] ?? 0;
    if (isF && dep >= 0.01 && dep <= 0.09) shallowF[i] = 1;
    if (isF && dep >= 0.1) deepF[i] = 1;
    const mySt = rawSts[i];
    if (shallowF[i] === 1 && mySt !== null && validSts.length >= 2) {
      const otherMean = (stTot - mySt) / (validSts.length - 1);
      relGuts[i] = clamp((otherMean - mySt) / 0.1, 0, 2);
    }
    if (mySt !== null && mySt >= 0.2) {
      if (gp[i] >= 3) slowA[i] = 1;
      else slowB[i] = 1;
    }
  }

  const tilts = ex?.tilts ?? [-0.5, -0.5, -0.5, -0.5, -0.5, -0.5];
  const outerTilt = tilts.map((t, i) => (courses[i] >= 4 ? Math.max(0, t) : 0));

  const cToI = new Array<number>(7).fill(-1);
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    if (c >= 1 && c <= 6) cToI[c] = i;
  }

  const vB1 = venueStats.venueB1Diff[race.venue] ?? 0;
  const vC34 = venueStats.venueC34Diff[race.venue] ?? 0;

  const relTmIn = new Array<number>(6).fill(0);
  const relTmOut = new Array<number>(6).fill(0);
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    if (c >= 2 && cToI[c - 1] >= 0) relTmIn[i] = tmZ[i] - tmZ[cToI[c - 1]];
    if (c <= 5 && cToI[c + 1] >= 0) relTmOut[i] = tmZ[i] - tmZ[cToI[c + 1]];
  }

  const c1i = cToI[1] >= 0 ? cToI[1] : 0;
  const c2i = cToI[2] >= 0 ? cToI[2] : 1;

  if (mode === "base") {
    const wall2Wk = gp[c2i] <= 2 && (tRanks[c2i] >= 4 || exStArr[c2i] >= 0.18) ? 1 : 0;
    const c1Wk = tRanks[c1i] >= 4 || exStArr[c1i] >= 0.18 ? 1 : 0;

    const m1 = Array.from({ length: 6 }, (_, i) => {
      const f = new Array<number>(CAUSAL_BASE_D1).fill(0);
      const c = courses[i];
      if (i >= 1) f[i - 1] = 1; // 0..4 boat 2..6
      if (c >= 2 && c <= 6) f[5 + c - 2] = 1; // 5..9 course 2..6
      f[10] = gpC[i];
      f[11] = tmZ[i];
      f[12] = tRanks[i] === 1 ? 1 : 0;
      f[13] = shallowF[i];
      f[14] = relGuts[i];
      f[15] = deepF[i];
      f[16] = slowA[i];
      f[17] = slowB[i];
      f[18] = outerTilt[i];
      f[19] = vB1 * B1_CONTRAST[i];
      f[20] = vC34 * (c === 3 || c === 4 ? 1 : -0.5);
      f[21] = relTmIn[i];
      f[22] = wall2Wk * WALL2_CONTRAST[i];
      f[23] = c1Wk * C1_WEAK_CONTRAST[i];
      f[24] = -online[i].relStBias / 0.03;
      f[25] =
        (c === 1 ? online[i].inWinSkill : c <= 3 ? online[i].midWinSkill : online[i].outTop3Skill) * 3.0;
      return f;
    });

    const m2 = Array.from({ length: 6 }, (_, i) => {
      const f = new Array<number>(CAUSAL_BASE_D2).fill(0);
      const c = courses[i];
      if (i >= 1) f[i - 1] = 1;
      if (c >= 2 && c <= 6) f[5 + c - 2] = 1;
      f[10] = gpC[i];
      f[11] = tmZ[i];
      f[12] = relGuts[i];
      f[13] = -online[i].relStBias / 0.03;
      f[14] = c >= 4 ? online[i].outTop3Skill * 3.0 : 0;
      return f;
    });

    const m3 = Array.from({ length: 6 }, (_, i) => {
      const f = new Array<number>(CAUSAL_BASE_D3).fill(0);
      const c = courses[i];
      if (i >= 1) f[i - 1] = 1;
      f[5] = gpC[i];
      f[6] = tmZ[i];
      f[7] = relGuts[i];
      f[8] = outerTilt[i];
      f[9] = c >= 4 ? online[i].outTop3Skill * 3.0 : 0;
      return f;
    });

    return { m1, m2, m3, courses };
  }

  // RICH mode
  const nwr = race.entries.map((e) => e.nationalWinRate ?? 5.0);
  const nwrMean = nwr.reduce((a, b) => a + b, 0) / 6;
  const nwrC = nwr.map((v) => v - nwrMean);
  const nwrZ = zscore(nwr);
  const n2rZ = zscore(race.entries.map((e) => e.national2Rate ?? 30.0));
  const n3rZ = zscore(race.entries.map((e) => e.national3Rate ?? 50.0));
  const lwrDiff = race.entries.map((e, i) => {
    const lw = e.localWinRate && e.localWinRate > 0 ? e.localWinRate : nwr[i];
    return clamp((lw - nwr[i]) / 1.5, -2, 2);
  });
  const ast = race.entries.map((e) => e.avgSt ?? 0.17);
  const astZ = zscore(ast).map((v) => -v);
  const fc = race.entries.map((e) => Math.min(e.flyingCount ?? 0, 2));
  const m2rZ = zscore(race.entries.map((e) => e.motor2Rate ?? 33.0));
  const b2rZ = zscore(race.entries.map((e) => e.boat2Rate ?? 33.0));
  const wt = (ex?.weights ?? [52, 52, 52, 52, 52, 52]).map((w) => w ?? 52.0);
  const wtZ = zscore(wt).map((v) => -v);

  const relNwrIn = new Array<number>(6).fill(0);
  const relAstIn = new Array<number>(6).fill(0);
  const relAstOut = new Array<number>(6).fill(0);
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    if (c >= 2 && cToI[c - 1] >= 0) {
      const ii = cToI[c - 1];
      relNwrIn[i] = (nwr[i] - nwr[ii]) / 1.5;
      relAstIn[i] = (ast[ii] - ast[i]) / 0.03;
    }
    if (c <= 5 && cToI[c + 1] >= 0) {
      const oi = cToI[c + 1];
      relAstOut[i] = (ast[i] - ast[oi]) / 0.03;
    }
  }

  const c3i = cToI[3] >= 0 ? cToI[3] : 2;
  const c4i = cToI[4] >= 0 ? cToI[4] : 3;
  const wall2Rich = ast[c2i] >= 0.18 && nwr[c2i] < 5.2 ? 1 : 0;
  const kado4Atk = ast[c3i] - ast[c4i] >= 0.02 && tm[c3i] - tm[c4i] >= 0.04 ? 1 : 0;

  const m1 = Array.from({ length: 6 }, (_, i) => {
    const f = new Array<number>(CAUSAL_RICH_D1).fill(0);
    const c = courses[i];
    if (i >= 1) f[i - 1] = 1;
    if (c >= 2 && c <= 6) f[5 + c - 2] = 1;
    f[10] = nwrC[i] / 1.5;
    f[11] = nwrZ[i];
    f[12] = n2rZ[i];
    f[13] = n3rZ[i];
    f[14] = gpC[i];
    f[15] = lwrDiff[i];
    f[16] = astZ[i];
    f[17] = (0.165 - ast[i]) / 0.03;
    f[18] = fc[i];
    f[19] = fc[i] * (c === 1 ? 1 : 0);
    f[20] = m2rZ[i];
    f[21] = b2rZ[i];
    f[22] = tmZ[i];
    f[23] = tRanks[i] === 1 ? 1 : 0;
    f[24] = m2rZ[i] * tmZ[i];
    f[25] = shallowF[i];
    f[26] = relGuts[i];
    f[27] = deepF[i];
    f[28] = slowA[i];
    f[29] = slowB[i];
    f[30] = outerTilt[i];
    f[31] = wtZ[i];
    f[32] = vB1 * B1_CONTRAST[i];
    f[33] = vC34 * (c === 3 || c === 4 ? 1 : -0.5);
    f[34] = relTmIn[i];
    f[35] = relAstIn[i];
    f[36] = relAstOut[i];
    f[37] = relNwrIn[i];
    f[38] = wall2Rich * WALL2_CONTRAST[i];
    f[39] = kado4Atk * KADO4_CONTRAST[i];
    f[40] = -online[i].relStBias / 0.03;
    f[41] =
      (c === 1 ? online[i].inWinSkill : c <= 3 ? online[i].midWinSkill : online[i].outTop3Skill) * 3.0;
    return f;
  });

  const m2 = Array.from({ length: 6 }, (_, i) => {
    const f = new Array<number>(CAUSAL_RICH_D2).fill(0);
    const c = courses[i];
    if (i >= 1) f[i - 1] = 1;
    if (c >= 2 && c <= 6) f[5 + c - 2] = 1;
    f[10] = nwrZ[i];
    f[11] = n2rZ[i];
    f[12] = astZ[i];
    f[13] = m2rZ[i];
    f[14] = tmZ[i];
    f[15] = relGuts[i];
    f[16] = fc[i];
    f[17] = outerTilt[i];
    f[18] = c >= 4 ? online[i].outTop3Skill * 3.0 : 0;
    return f;
  });

  const m3 = Array.from({ length: 6 }, (_, i) => {
    const f = new Array<number>(CAUSAL_RICH_D3).fill(0);
    const c = courses[i];
    if (i >= 1) f[i - 1] = 1;
    if (c >= 2 && c <= 6) f[5 + c - 2] = 1;
    f[10] = nwrZ[i];
    f[11] = n3rZ[i];
    f[12] = m2rZ[i];
    f[13] = tmZ[i];
    f[14] = relGuts[i];
    f[15] = c >= 4 ? online[i].outTop3Skill * 3.0 : 0;
    return f;
  });

  return { m1, m2, m3, courses };
}

export interface CausalPlFittedModel {
  mode: CausalPlMode;
  trainingCount: number;
  venueStats: CausalVenueStats;
  w1: number[];
  w2: number[];
  wTr: number[];
  w3: number[];
}

export function fitCausalPl(
  samples: readonly { race: RichBoatRace; online: readonly RacerOnlineSnapshot[] }[],
  mode: CausalPlMode,
  options: { l2?: number; iters?: number; lr?: number } = {},
): CausalPlFittedModel | null {
  const valid = samples.filter((s) => s.race.outcome !== null && s.race.exhibition !== null);
  if (valid.length === 0) return null;

  const venueStats = computeCausalVenueStats(valid.map((s) => s.race));
  const d1 = mode === "rich" ? CAUSAL_RICH_D1 : CAUSAL_BASE_D1;
  const d2 = mode === "rich" ? CAUSAL_RICH_D2 : CAUSAL_BASE_D2;
  const d3 = mode === "rich" ? CAUSAL_RICH_D3 : CAUSAL_BASE_D3;

  const prepared = valid.map((s) => {
    const built = buildCausalFeatureMatrices(s.race, s.online, venueStats, mode);
    const ord = s.race.outcome!.order;
    return {
      s1: toSparse(built.m1),
      s2: toSparse(built.m2),
      s3: toSparse(built.m3),
      courses: built.courses,
      o0: ord[0] - 1,
      o1: ord[1] - 1,
      o2: ord[2] - 1,
    };
  });

  const w1 = new Float64Array(d1);
  const w2 = new Float64Array(d2);
  const wTr = new Float64Array(30);
  const w3 = new Float64Array(d3);

  const v1 = new Float64Array(d1);
  const v2 = new Float64Array(d2);
  const vTr = new Float64Array(30);
  const v3 = new Float64Array(d3);

  const g1 = new Float64Array(d1);
  const g2 = new Float64Array(d2);
  const gTr = new Float64Array(30);
  const g3 = new Float64Array(d3);

  const sc1 = new Float64Array(6);
  const sc2 = new Float64Array(6);
  const sc3 = new Float64Array(6);
  const exps = new Float64Array(6);

  const n = prepared.length;
  const l2 = options.l2 ?? (mode === "rich" ? 0.04 : 0.05);
  const iters = options.iters ?? 160;
  const lr = options.lr ?? 0.25;
  const mu = 0.85;

  for (let it = 0; it < iters; it++) {
    g1.fill(0);
    g2.fill(0);
    gTr.fill(0);
    g3.fill(0);

    for (let sIdx = 0; sIdx < n; sIdx++) {
      const { s1, s2, s3, courses, o0, o1, o2 } = prepared[sIdx];
      for (let i = 0; i < 6; i++) {
        let sum = 0;
        const r1 = s1[i];
        for (let j = 0; j < r1.idx.length; j++) sum += w1[r1.idx[j]] * r1.val[j];
        sc1[i] = sum;
      }

      // Stage 1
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

      // Stage 2
      {
        const c1 = courses[o0];
        let max = -Infinity;
        for (let i = 0; i < 6; i++) {
          if (i === o0) continue;
          let sum = sc1[i] + wTr[transitionIndex(c1, courses[i])];
          const r2 = s2[i];
          for (let j = 0; j < r2.idx.length; j++) sum += w2[r2.idx[j]] * r2.val[j];
          sc2[i] = sum;
          if (sum > max) max = sum;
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
          gTr[transitionIndex(c1, courses[i])] += coef;
        }
      }

      // Stage 3
      {
        let max = -Infinity;
        for (let i = 0; i < 6; i++) {
          if (i === o0 || i === o1) continue;
          let sum = sc1[i];
          const r3 = s3[i];
          for (let j = 0; j < r3.idx.length; j++) sum += w3[r3.idx[j]] * r3.val[j];
          sc3[i] = sum;
          if (sum > max) max = sum;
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

    const invN = 1 / n;
    for (let k = 0; k < d1; k++) {
      v1[k] = mu * v1[k] + lr * (g1[k] * invN - l2 * w1[k]);
      w1[k] += v1[k];
    }
    for (let k = 0; k < d2; k++) {
      v2[k] = mu * v2[k] + lr * (g2[k] * invN - l2 * 1.5 * w2[k]);
      w2[k] += v2[k];
    }
    for (let k = 0; k < 30; k++) {
      vTr[k] = mu * vTr[k] + lr * (gTr[k] * invN - l2 * 1.5 * wTr[k]);
      wTr[k] += vTr[k];
    }
    for (let k = 0; k < d3; k++) {
      v3[k] = mu * v3[k] + lr * (g3[k] * invN - l2 * 1.5 * w3[k]);
      w3[k] += v3[k];
    }
  }

  return {
    mode,
    trainingCount: n,
    venueStats,
    w1: Array.from(w1),
    w2: Array.from(w2),
    wTr: Array.from(wTr),
    w3: Array.from(w3),
  };
}

export function predictCausalPl(
  model: CausalPlFittedModel,
  race: Pick<RichBoatRace, "venue" | "entries" | "exhibition" | "hasRichRacelist">,
  online: readonly RacerOnlineSnapshot[],
): TrifectaDistribution {
  const { m1, m2, m3, courses } = buildCausalFeatureMatrices(race, online, model.venueStats, model.mode);

  const sc1 = m1.map((row) => row.reduce((s, v, k) => s + v * model.w1[k], 0));
  const sc2Base = m2.map((row, i) => sc1[i] + row.reduce((s, v, k) => s + v * model.w2[k], 0));
  const sc3Base = m3.map((row, i) => sc1[i] + row.reduce((s, v, k) => s + v * model.w3[k], 0));

  const max1 = Math.max(...sc1);
  const e1 = sc1.map((v) => Math.exp(v - max1));
  const s1Sum = e1.reduce((a, b) => a + b, 0);
  const p1 = e1.map((v) => v / s1Sum);

  const dist: TrifectaDistribution = {};
  for (let i = 0; i < 6; i++) {
    const pi = p1[i];
    const ci = courses[i];

    let max2 = -Infinity;
    const s2 = new Array<number>(6).fill(-Infinity);
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const val = sc2Base[j] + model.wTr[transitionIndex(ci, courses[j])];
      s2[j] = val;
      if (val > max2) max2 = val;
    }
    let s2Sum = 0;
    const e2 = new Array<number>(6).fill(0);
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const v = Math.exp(s2[j] - max2);
      e2[j] = v;
      s2Sum += v;
    }

    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const pij = pi * (e2[j] / s2Sum);

      let max3 = -Infinity;
      for (let k = 0; k < 6; k++) {
        if (k === i || k === j) continue;
        if (sc3Base[k] > max3) max3 = sc3Base[k];
      }
      let s3Sum = 0;
      const e3 = new Array<number>(6).fill(0);
      for (let k = 0; k < 6; k++) {
        if (k === i || k === j) continue;
        const v = Math.exp(sc3Base[k] - max3);
        e3[k] = v;
        s3Sum += v;
      }

      for (let k = 0; k < 6; k++) {
        if (k === i || k === j) continue;
        dist[`${i + 1}-${j + 1}-${k + 1}`] = pij * (e3[k] / s3Sum);
      }
    }
  }
  return dist;
}
