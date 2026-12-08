// GenMC: 競艇のレース展開そのものを確率的に再現する生成モデル（Rao-Blackwellized モンテカルロ・シミュレータ）。
// 因果グラフ:
//   X -> 相関付き6艇本番ST S ~ N(mu(X), Sigma) [Cholesky L]
//     -> スリット隊形 Slit(S, X)
//     -> 1着艇・決まり手分岐 (逃げ / 差し / まくり / まくり差し)
//     -> 展開条件付き2着・3着着順 (b1, b2, b3)
// オッズ・人気は一切使用しない。
import {
  buildCausalFeatureMatrices,
  CAUSAL_BASE_D1,
  CAUSAL_RICH_D1,
  CAUSAL_BASE_D2,
  CAUSAL_RICH_D2,
  CAUSAL_BASE_D3,
  CAUSAL_RICH_D3,
  computeCausalVenueStats,
  transitionIndex,
  type CausalPlMode,
} from "./causal-pl";
import type {
  CausalVenueStats,
  RacerOnlineSnapshot,
  RichBoatRace,
  TrifectaDistribution,
} from "./types";

const B1_CONTRAST = [5 / 6, -1 / 6, -1 / 6, -1 / 6, -1 / 6, -1 / 6] as const;
const WALL2_CONTRAST = [-0.45, -0.45, 0.45, 0.45, 0, 0] as const;
const KADO4_CONTRAST = [-0.45, -0.2, -0.35, 0.7, 0.3, 0] as const;

export const ST_FEAT_DIM = 10;
export const SLIT_FEAT_DIM = 6;

export interface StGenerativeModel {
  /** コース別期待STの線形回帰係数 (ST_FEAT_DIM) */
  beta: number[];
  /** 6x6 本番ST残差共分散行列 */
  covariance: number[][];
  /** コレスキー下三角行列 L (L * L^T = covariance) */
  choleskyL: number[][];
  trainingCount: number;
}

export interface GenMcFittedModel {
  mode: CausalPlMode;
  trainingCount: number;
  venueStats: CausalVenueStats;
  stModel: StGenerativeModel;
  w1: number[];
  w2: number[];
  wTr: number[];
  wTac: number[]; // [makuri_suji, inner_crush, sashi_remain]
  w3: number[];
}

export interface GenMcPrediction {
  distribution: TrifectaDistribution;
  /** 仮想レース生成から得られた1着コース別確率 (C1..C6) */
  firstCourseProbs: number[];
  /** スリットSTのゆらぎに対する1着確率の標準偏差平均（ST感度・展開不確実性） */
  stSensitivity: number;
}

/** 決定論的 PRNG (Mulberry32) */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** ガウス消去法で A * x = b を解く（小次元リッジ回帰用）。 */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    if (Math.abs(diag) < 1e-12) continue;
    for (let r = col + 1; r < n; r++) {
      const factor = M[r][col] / diag;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i][n];
    for (let j = i + 1; j < n; j++) sum -= M[i][j] * x[j];
    x[i] = Math.abs(M[i][i]) > 1e-12 ? sum / M[i][i] : 0;
  }
  return x;
}

/** 対称正定値行列のコレスキー分解 (6x6)。 */
export function choleskyDecompose(mat: readonly (readonly number[])[]): number[][] {
  const n = mat.length;
  const L: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = mat[i][j];
      for (let k = 0; k < j; k++) sum -= L[i][k] * L[j][k];
      if (i === j) {
        L[i][j] = Math.sqrt(Math.max(sum, 1e-8));
      } else {
        L[i][j] = L[j][j] > 1e-12 ? sum / L[j][j] : 0;
      }
    }
  }
  return L;
}

/** コース 1..6 順に整列した本番ST予測特徴量行列 (6 x ST_FEAT_DIM) を構築する。 */
export function buildStFeatureMatrix(
  race: Pick<RichBoatRace, "entries" | "exhibition">,
  online: readonly RacerOnlineSnapshot[],
): number[][] {
  const ex = race.exhibition;
  const courses = ex?.courses ?? [1, 2, 3, 4, 5, 6];
  const cToI = new Array<number>(7).fill(-1);
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    if (c >= 1 && c <= 6) cToI[c] = i;
  }

  const rawSts = ex?.sts ?? [null, null, null, null, null, null];
  const validEx = rawSts.filter((s): s is number => s !== null && Number.isFinite(s));
  const exMean = validEx.length > 0 ? validEx.reduce((a, b) => a + b, 0) / validEx.length : 0.15;

  const mat: number[][] = [];
  for (let c = 1; c <= 6; c++) {
    const bi = cToI[c] >= 0 ? cToI[c] : c - 1;
    const e = race.entries[bi];
    const ast = e.avgSt ?? 0.17;
    const fc = Math.min(e.flyingCount ?? 0, 2);
    const isF = ex?.isF[bi] === true;
    const dep = ex?.fDepth[bi] ?? 0;
    const sf = isF && dep >= 0.01 && dep <= 0.09 ? 1 : 0;
    const df = isF && dep >= 0.1 ? 1 : 0;
    const es = rawSts[bi] !== null && Number.isFinite(rawSts[bi]!) ? rawSts[bi]! : exMean;
    mat.push([
      1.0,
      ast,
      fc,
      sf,
      df,
      es - exMean,
      online[bi].relStBias,
      c === 1 ? 1 : 0,
      c === 4 ? 1 : 0,
      c >= 5 ? 1 : 0,
    ]);
  }
  return mat;
}

/** 6コースの本番ST (C1..C6) から、各艇 (boat 1..6) のスリット隊形因果特徴量 (6 x 6) を算出する。 */
export function computeSlitFeaturesFromSt(
  stByCourse: readonly number[],
  courses: readonly number[],
): number[][] {
  let meanSt = 0;
  for (let c = 0; c < 6; c++) meanSt += stByCourse[c];
  meanSt /= 6;

  let minOthC1 = Infinity;
  for (let c = 1; c < 6; c++) if (stByCourse[c] < minOthC1) minOthC1 = stByCourse[c];
  const c1Late = Math.max(0, stByCourse[0] - minOthC1) / 0.05;
  const c2Late = Math.max(0, stByCourse[1] - Math.min(stByCourse[2], stByCourse[3])) / 0.05;
  const kado4Punch = Math.max(0, stByCourse[2] - stByCourse[3]) / 0.05;

  const out: number[][] = [];
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    const myS = stByCourse[c - 1];
    out.push([
      (meanSt - myS) / 0.05,
      c >= 2 ? (stByCourse[c - 2] - myS) / 0.05 : 0,
      c <= 5 ? (myS - stByCourse[c]) / 0.05 : 0,
      c1Late * -B1_CONTRAST[i],
      c2Late * WALL2_CONTRAST[i],
      kado4Punch * KADO4_CONTRAST[i],
    ]);
  }
  return out;
}

/** 訓練サンプルから多変量本番ST生成モデル（期待値＋6x6相関構造）を学習する。 */
export function fitStGenerativeModel(
  samples: readonly { race: RichBoatRace; online: readonly RacerOnlineSnapshot[] }[],
): StGenerativeModel {
  const xtx: number[][] = Array.from({ length: ST_FEAT_DIM }, () => new Array<number>(ST_FEAT_DIM).fill(0));
  const xty = new Array<number>(ST_FEAT_DIM).fill(0);

  const validPairs: { x: number[][]; y: number[] }[] = [];

  for (const s of samples) {
    const out = s.race.outcome;
    const ex = s.race.exhibition;
    if (!out || !ex) continue;
    if (out.actualSts.some((v) => v === null || !Number.isFinite(v))) continue;

    const cToI = new Array<number>(7).fill(-1);
    for (let i = 0; i < 6; i++) cToI[ex.courses[i]] = i;
    const y: number[] = [];
    let ok = true;
    for (let c = 1; c <= 6; c++) {
      const bi = cToI[c];
      if (bi < 0 || out.actualSts[bi] === null) {
        ok = false;
        break;
      }
      y.push(out.actualSts[bi]!);
    }
    if (!ok) continue;

    const x = buildStFeatureMatrix(s.race, s.online);
    validPairs.push({ x, y });
    for (let c = 0; c < 6; c++) {
      const row = x[c];
      const yc = y[c];
      for (let a = 0; a < ST_FEAT_DIM; a++) {
        xty[a] += row[a] * yc;
        for (let b = a; b < ST_FEAT_DIM; b++) {
          xtx[a][b] += row[a] * row[b];
        }
      }
    }
  }

  for (let a = 0; a < ST_FEAT_DIM; a++) {
    for (let b = 0; b < a; b++) xtx[a][b] = xtx[b][a];
    if (a > 0) xtx[a][a] += 1.0; // Ridge penalty (except intercept)
  }

  const beta =
    validPairs.length >= 10
      ? solveLinearSystem(xtx, xty)
      : [0.03, 0.75, 0.018, 0, 0.012, 0.03, 0, -0.006, 0.002, 0.015];

  // 6x6 residual covariance
  const cov: number[][] = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
  if (validPairs.length >= 20) {
    const resList: number[][] = [];
    const meanRes = new Array<number>(6).fill(0);
    for (const p of validPairs) {
      const r = new Array<number>(6);
      for (let c = 0; c < 6; c++) {
        let pred = 0;
        for (let d = 0; d < ST_FEAT_DIM; d++) pred += p.x[c][d] * beta[d];
        r[c] = p.y[c] - pred;
        meanRes[c] += r[c];
      }
      resList.push(r);
    }
    const n = resList.length;
    for (let c = 0; c < 6; c++) meanRes[c] /= n;
    for (const r of resList) {
      for (let a = 0; a < 6; a++) {
        for (let b = a; b < 6; b++) {
          cov[a][b] += (r[a] - meanRes[a]) * (r[b] - meanRes[b]);
        }
      }
    }
    const denom = Math.max(1, n - 1);
    for (let a = 0; a < 6; a++) {
      for (let b = a; b < 6; b++) {
        cov[a][b] /= denom;
        cov[b][a] = cov[a][b];
      }
      cov[a][a] += 1e-6;
    }
  } else {
    for (let a = 0; a < 6; a++) {
      for (let b = 0; b < 6; b++) {
        cov[a][b] = a === b ? 0.0045 : 0.002;
      }
    }
  }

  return {
    beta,
    covariance: cov,
    choleskyL: choleskyDecompose(cov),
    trainingCount: validPairs.length,
  };
}

/** 本番ST生成モデルとスリット因果遷移モデルを統合学習する。 */
export function fitGenMc(
  samples: readonly { race: RichBoatRace; online: readonly RacerOnlineSnapshot[] }[],
  mode: CausalPlMode,
  options: { l2?: number; iters?: number; lr?: number } = {},
): GenMcFittedModel | null {
  const valid = samples.filter(
    (s) =>
      s.race.outcome !== null &&
      s.race.exhibition !== null &&
      s.race.outcome.actualSts.every((v) => v !== null && Number.isFinite(v)),
  );
  if (valid.length === 0) return null;

  const venueStats = computeCausalVenueStats(valid.map((s) => s.race));
  const stModel = fitStGenerativeModel(valid);

  const d1Base = mode === "rich" ? CAUSAL_RICH_D1 : CAUSAL_BASE_D1;
  const d1 = d1Base + SLIT_FEAT_DIM;
  const d2 = mode === "rich" ? CAUSAL_RICH_D2 : CAUSAL_BASE_D2;
  const d3 = mode === "rich" ? CAUSAL_RICH_D3 : CAUSAL_BASE_D3;

  const prepared = valid.map((s) => {
    const built = buildCausalFeatureMatrices(s.race, s.online, venueStats, mode);
    const out = s.race.outcome!;
    const cToI = new Array<number>(7).fill(-1);
    for (let i = 0; i < 6; i++) cToI[built.courses[i]] = i;
    const stByCourse = Array.from({ length: 6 }, (_, c) => {
      const bi = cToI[c + 1];
      return bi >= 0 && out.actualSts[bi] !== null ? out.actualSts[bi]! : 0.16;
    });
    const slitMat = computeSlitFeaturesFromSt(stByCourse, built.courses);
    const m1 = built.m1.map((row, i) => [...row, ...slitMat[i]]);

    const o0 = out.order[0] - 1;
    const o1 = out.order[1] - 1;
    const o2 = out.order[2] - 1;
    const cw = built.courses[o0];
    const makMargin = cw >= 2 ? Math.max(0, stByCourse[cw - 2] - stByCourse[cw - 1]) / 0.05 : 0;
    const sasMargin = cw >= 2 ? Math.max(0, stByCourse[cw - 1] - stByCourse[0]) / 0.05 : 0;

    return {
      m1,
      m2: built.m2,
      m3: built.m3,
      courses: built.courses,
      o0,
      o1,
      o2,
      makMargin,
      sasMargin,
    };
  });

  const w1 = new Float64Array(d1);
  const w2 = new Float64Array(d2);
  const wTr = new Float64Array(30);
  const wTac = new Float64Array(3);
  const w3 = new Float64Array(d3);

  const v1 = new Float64Array(d1);
  const v2 = new Float64Array(d2);
  const vTr = new Float64Array(30);
  const vTac = new Float64Array(3);
  const v3 = new Float64Array(d3);

  const g1 = new Float64Array(d1);
  const g2 = new Float64Array(d2);
  const gTr = new Float64Array(30);
  const gTac = new Float64Array(3);
  const g3 = new Float64Array(d3);

  const sc1 = new Float64Array(6);
  const sc2 = new Float64Array(6);
  const sc3 = new Float64Array(6);
  const exps = new Float64Array(6);

  const n = prepared.length;
  const l2 = options.l2 ?? 0.05;
  const iters = options.iters ?? 200;
  const lr = options.lr ?? 0.06;
  const mu = 0.85;

  for (let it = 0; it < iters; it++) {
    g1.fill(0);
    g2.fill(0);
    gTr.fill(0);
    gTac.fill(0);
    g3.fill(0);

    for (let sIdx = 0; sIdx < n; sIdx++) {
      const { m1, m2, m3, courses, o0, o1, o2, makMargin, sasMargin } = prepared[sIdx];
      for (let i = 0; i < 6; i++) {
        let s = 0;
        const row = m1[i];
        for (let k = 0; k < d1; k++) s += w1[k] * row[k];
        sc1[i] = s;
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
          const row = m1[i];
          for (let k = 0; k < d1; k++) if (row[k] !== 0) g1[k] += coef * row[k];
        }
      }

      // Stage 2
      {
        const cw = courses[o0];
        let max = -Infinity;
        for (let i = 0; i < 6; i++) {
          if (i === o0) continue;
          const ci = courses[i];
          let s = sc1[i] + wTr[transitionIndex(cw, ci)];
          const row = m2[i];
          for (let k = 0; k < d2; k++) s += w2[k] * row[k];
          if (cw >= 2 && (ci === cw + 1 || ci === cw + 2)) s += wTac[0] * makMargin;
          if (cw >= 3 && ci < cw) s += wTac[1] * makMargin;
          if (cw >= 2 && ci === 1) s += wTac[2] * sasMargin;
          sc2[i] = s;
          if (s > max) max = s;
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
          const ci = courses[i];
          const coef = (i === o1 ? 1 : 0) - exps[i] * inv;
          const r1 = m1[i];
          for (let k = 0; k < d1; k++) if (r1[k] !== 0) g1[k] += coef * r1[k];
          const r2 = m2[i];
          for (let k = 0; k < d2; k++) if (r2[k] !== 0) g2[k] += coef * r2[k];
          gTr[transitionIndex(cw, ci)] += coef;
          if (cw >= 2 && (ci === cw + 1 || ci === cw + 2)) gTac[0] += coef * makMargin;
          if (cw >= 3 && ci < cw) gTac[1] += coef * makMargin;
          if (cw >= 2 && ci === 1) gTac[2] += coef * sasMargin;
        }
      }

      // Stage 3
      {
        let max = -Infinity;
        for (let i = 0; i < 6; i++) {
          if (i === o0 || i === o1) continue;
          let s = sc1[i];
          const row = m3[i];
          for (let k = 0; k < d3; k++) s += w3[k] * row[k];
          sc3[i] = s;
          if (s > max) max = s;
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
          const r1 = m1[i];
          for (let k = 0; k < d1; k++) if (r1[k] !== 0) g1[k] += coef * r1[k];
          const r3 = m3[i];
          for (let k = 0; k < d3; k++) if (r3[k] !== 0) g3[k] += coef * r3[k];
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
    for (let k = 0; k < 3; k++) {
      vTac[k] = mu * vTac[k] + lr * (gTac[k] * invN - l2 * 1.5 * wTac[k]);
      wTac[k] += vTac[k];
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
    stModel,
    w1: Array.from(w1),
    w2: Array.from(w2),
    wTr: Array.from(wTr),
    wTac: Array.from(wTac),
    w3: Array.from(w3),
  };
}

/** 与えられた6コースSTベクトル S の下での条件付き3連単確率分布を計算する（事後敗因分解にも再利用）。 */
export function evaluateGivenSlitSt(
  model: GenMcFittedModel,
  baseSc1: readonly number[],
  baseSc2Off: readonly number[],
  baseSc3Off: readonly number[],
  courses: readonly number[],
  stByCourse: readonly number[],
): { probs: Float64Array; p1: number[] } {
  const d1Base = model.w1.length - SLIT_FEAT_DIM;
  const slitF = computeSlitFeaturesFromSt(stByCourse, courses);

  const sc1 = new Array<number>(6);
  let max1 = -Infinity;
  for (let i = 0; i < 6; i++) {
    let s = baseSc1[i];
    for (let k = 0; k < SLIT_FEAT_DIM; k++) s += slitF[i][k] * model.w1[d1Base + k];
    sc1[i] = s;
    if (s > max1) max1 = s;
  }
  const e1 = sc1.map((v) => Math.exp(v - max1));
  const sum1 = e1.reduce((a, b) => a + b, 0);
  const p1 = e1.map((v) => v / sum1);

  const probs = new Float64Array(120);
  let idx = 0;
  for (let i = 0; i < 6; i++) {
    const pi = p1[i];
    const ci = courses[i];
    const makM = ci >= 2 ? Math.max(0, stByCourse[ci - 2] - stByCourse[ci - 1]) / 0.05 : 0;
    const sasM = ci >= 2 ? Math.max(0, stByCourse[ci - 1] - stByCourse[0]) / 0.05 : 0;

    let max2 = -Infinity;
    const s2 = new Array<number>(6).fill(-Infinity);
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const cj = courses[j];
      let v = sc1[j] + baseSc2Off[j] + model.wTr[transitionIndex(ci, cj)];
      if (ci >= 2 && (cj === ci + 1 || cj === ci + 2)) v += model.wTac[0] * makM;
      if (ci >= 3 && cj < ci) v += model.wTac[1] * makM;
      if (ci >= 2 && cj === 1) v += model.wTac[2] * sasM;
      s2[j] = v;
      if (v > max2) max2 = v;
    }
    let sum2 = 0;
    const e2 = new Array<number>(6).fill(0);
    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const ev = Math.exp(s2[j] - max2);
      e2[j] = ev;
      sum2 += ev;
    }

    for (let j = 0; j < 6; j++) {
      if (j === i) continue;
      const pij = pi * (e2[j] / sum2);

      let max3 = -Infinity;
      for (let k = 0; k < 6; k++) {
        if (k === i || k === j) continue;
        const v = sc1[k] + baseSc3Off[k];
        if (v > max3) max3 = v;
      }
      let sum3 = 0;
      const e3 = new Array<number>(6).fill(0);
      for (let k = 0; k < 6; k++) {
        if (k === i || k === j) continue;
        const ev = Math.exp(sc1[k] + baseSc3Off[k] - max3);
        e3[k] = ev;
        sum3 += ev;
      }
      for (let k = 0; k < 6; k++) {
        if (k === i || k === j) continue;
        probs[idx++] = pij * (e3[k] / sum3);
      }
    }
  }
  return { probs, p1 };
}

const BOAT_TRIPLES_STR: readonly string[] = (() => {
  const out: string[] = [];
  for (let i = 1; i <= 6; i++) {
    for (let j = 1; j <= 6; j++) {
      if (j === i) continue;
      for (let k = 1; k <= 6; k++) {
        if (k === i || k === j) continue;
        out.push(`${i}-${j}-${k}`);
      }
    }
  }
  return out;
})();

/** Antithetic Rao-Blackwellized Monte Carlo で仮想レースを生成・積分する。 */
export function predictGenMc(
  model: GenMcFittedModel,
  race: Pick<RichBoatRace, "venue" | "entries" | "exhibition" | "hasRichRacelist">,
  online: readonly RacerOnlineSnapshot[],
  options: { nPairs?: number; seed?: number } = {},
): GenMcPrediction {
  const nPairs = options.nPairs ?? 48;
  const seed = options.seed ?? 101;
  const built = buildCausalFeatureMatrices(race, online, model.venueStats, model.mode);
  const d1Base = model.w1.length - SLIT_FEAT_DIM;

  const baseSc1 = built.m1.map((row) => {
    let s = 0;
    for (let k = 0; k < d1Base; k++) s += row[k] * model.w1[k];
    return s;
  });
  const baseSc2Off = built.m2.map((row) => row.reduce((s, v, k) => s + v * model.w2[k], 0));
  const baseSc3Off = built.m3.map((row) => row.reduce((s, v, k) => s + v * model.w3[k], 0));

  const xSt = buildStFeatureMatrix(race, online);
  const muSt = xSt.map((row) => row.reduce((s, v, d) => s + v * model.stModel.beta[d], 0));
  const L = model.stModel.choleskyL;

  const rng = mulberry32(seed);
  const nextNormal = () => {
    const u1 = Math.max(rng(), 1e-12);
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const accProbs = new Float64Array(120);
  const p1Sum = new Float64Array(6);
  const p1SqSum = new Float64Array(6);
  const totalSims = nPairs * 2;
  const z = new Array<number>(6);
  const sPos = new Array<number>(6);
  const sNeg = new Array<number>(6);

  for (let p = 0; p < nPairs; p++) {
    for (let c = 0; c < 6; c++) z[c] = nextNormal();
    for (let c = 0; c < 6; c++) {
      let lz = 0;
      for (let k = 0; k <= c; k++) lz += L[c][k] * z[k];
      sPos[c] = muSt[c] + lz;
      sNeg[c] = muSt[c] - lz;
    }

    for (const sVec of [sPos, sNeg]) {
      const res = evaluateGivenSlitSt(model, baseSc1, baseSc2Off, baseSc3Off, built.courses, sVec);
      for (let t = 0; t < 120; t++) accProbs[t] += res.probs[t];
      for (let i = 0; i < 6; i++) {
        p1Sum[i] += res.p1[i];
        p1SqSum[i] += res.p1[i] * res.p1[i];
      }
    }
  }

  const dist: TrifectaDistribution = {};
  for (let t = 0; t < 120; t++) {
    dist[BOAT_TRIPLES_STR[t]] = accProbs[t] / totalSims;
  }

  const firstCourseProbs = new Array<number>(6).fill(0);
  let sensSum = 0;
  for (let i = 0; i < 6; i++) {
    const m = p1Sum[i] / totalSims;
    const v = Math.max(0, p1SqSum[i] / totalSims - m * m);
    sensSum += Math.sqrt(v);
    firstCourseProbs[built.courses[i] - 1] = m;
  }

  return {
    distribution: dist,
    firstCourseProbs,
    stSensitivity: sensSum / 6,
  };
}
