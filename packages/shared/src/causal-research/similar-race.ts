// SimRace: 類似レース検索による完全独立ノンパラメトリック予測手法（ガウシアンカーネル k-NN）。
// 過去の確定レース（厳密に date < D）から、コース整列済みの構造ベクトルが類似する上位Kレースを検索し、
// その実績コース着順分布を類似度重み＋ディリクレ平滑化で集計して3連単確率分布を構成する。
// パラメトリックな Plackett-Luce（Hydro / CausalPL）とは完全に独立したアルゴリズム。
import {
  GRADE_POINTS,
  zscore,
  type CausalVenueStats,
  type RichBoatRace,
  type TrifectaDistribution,
} from "./types";

export type SimRaceMode = "rich" | "base";

const COURSE_TRIPLES: readonly [number, number, number][] = (() => {
  const out: [number, number, number][] = [];
  for (let c1 = 1; c1 <= 6; c1++) {
    for (let c2 = 1; c2 <= 6; c2++) {
      if (c2 === c1) continue;
      for (let c3 = 1; c3 <= 6; c3++) {
        if (c3 === c1 || c3 === c2) continue;
        out.push([c1, c2, c3]);
      }
    }
  }
  return out;
})();

const TRIPLE_TO_INDEX = new Map<string, number>();
COURSE_TRIPLES.forEach(([c1, c2, c3], idx) => {
  TRIPLE_TO_INDEX.set(`${c1}-${c2}-${c3}`, idx);
});

export function buildSimRaceVector(
  race: Pick<RichBoatRace, "venue" | "entries" | "exhibition" | "hasRichRacelist">,
  venueStats: CausalVenueStats,
  mode: SimRaceMode,
): Float64Array {
  const courses = race.exhibition?.courses ?? [1, 2, 3, 4, 5, 6];
  const cToI = new Array<number>(7).fill(-1);
  for (let i = 0; i < 6; i++) {
    const c = courses[i];
    if (c >= 1 && c <= 6) cToI[c] = i;
  }

  const tm = race.exhibition?.times ?? [6.8, 6.8, 6.8, 6.8, 6.8, 6.8];
  const tmZ = zscore(tm).map((v) => -v);
  const vB1 = venueStats.venueB1Diff[race.venue] ?? 0;
  const wakunari = courses.every((c, i) => c === i + 1) ? 1.0 : -1.0;

  if (mode === "base") {
    // 6 courses x 2 (grade_z, tm_z) + 4 global = 16 dims
    const v = new Float64Array(16);
    const gp = race.entries.map((e) => (e.grade ? GRADE_POINTS[e.grade] : 2.0));
    const gpZ = zscore(gp);
    for (let c = 1; c <= 6; c++) {
      const bi = cToI[c] >= 0 ? cToI[c] : c - 1;
      v[(c - 1) * 2 + 0] = gpZ[bi] * 1.3;
      v[(c - 1) * 2 + 1] = tmZ[bi] * 0.9;
    }
    const c1i = cToI[1] >= 0 ? cToI[1] : 0;
    const c2i = cToI[2] >= 0 ? cToI[2] : 1;
    let othersG = 0;
    for (let j = 0; j < 6; j++) if (j !== c1i) othersG += gp[j];
    v[12] = (gp[c1i] - othersG / 5) * 1.4;
    v[13] = (gp[c2i] - 2.5) * 0.8;
    v[14] = vB1 * 1.2;
    v[15] = wakunari;
    return v;
  }

  // RICH mode: 6 courses x 3 (nwr_z, ast_z, tm_z) + 6 global = 24 dims
  const v = new Float64Array(24);
  const nwr = race.entries.map((e) => e.nationalWinRate ?? 5.0);
  const ast = race.entries.map((e) => e.avgSt ?? 0.17);
  const nwrZ = zscore(nwr);
  const astZ = zscore(ast).map((x) => -x);

  for (let c = 1; c <= 6; c++) {
    const bi = cToI[c] >= 0 ? cToI[c] : c - 1;
    v[(c - 1) * 3 + 0] = nwrZ[bi] * 1.3;
    v[(c - 1) * 3 + 1] = astZ[bi] * 0.9;
    v[(c - 1) * 3 + 2] = tmZ[bi] * 0.9;
  }

  const c1i = cToI[1] >= 0 ? cToI[1] : 0;
  const c2i = cToI[2] >= 0 ? cToI[2] : 1;
  const c3i = cToI[3] >= 0 ? cToI[3] : 2;
  const c4i = cToI[4] >= 0 ? cToI[4] : 3;

  let othersNwr = 0;
  let othersAst = 0;
  for (let j = 0; j < 6; j++) {
    if (j !== c1i) {
      othersNwr += nwr[j];
      othersAst += ast[j];
    }
  }
  v[18] = ((nwr[c1i] - othersNwr / 5) / 1.5) * 1.5;
  v[19] = ((othersAst / 5 - ast[c1i]) / 0.03) * 1.0;
  v[20] = (nwr[c2i] - 5.0) / 1.5;
  v[21] = ((ast[c3i] - ast[c4i]) / 0.03 + (tm[c3i] - tm[c4i]) / 0.05) * 0.5;
  v[22] = vB1 * 1.2;
  v[23] = wakunari;
  return v;
}

export interface SimRaceIndex {
  mode: SimRaceMode;
  venueStats: CausalVenueStats;
  vectors: Float64Array[];
  tripleIndices: Int32Array;
  priorProbs: Float64Array;
}

export function buildSimRaceIndex(
  races: readonly RichBoatRace[],
  venueStats: CausalVenueStats,
  mode: SimRaceMode,
): SimRaceIndex {
  const vectors: Float64Array[] = [];
  const triples: number[] = [];
  const counts = new Float64Array(120);

  for (const r of races) {
    if (!r.outcome || !r.exhibition) continue;
    const [b1, b2, b3] = r.outcome.order;
    const c1 = r.exhibition.courses[b1 - 1];
    const c2 = r.exhibition.courses[b2 - 1];
    const c3 = r.exhibition.courses[b3 - 1];
    const tIdx = TRIPLE_TO_INDEX.get(`${c1}-${c2}-${c3}`);
    if (tIdx === undefined) continue;
    vectors.push(buildSimRaceVector(r, venueStats, mode));
    triples.push(tIdx);
    counts[tIdx] += 1;
  }

  const total = Math.max(1, triples.length);
  const priorProbs = new Float64Array(120);
  for (let i = 0; i < 120; i++) priorProbs[i] = counts[i] / total;

  return {
    mode,
    venueStats,
    vectors,
    tripleIndices: Int32Array.from(triples),
    priorProbs,
  };
}

export function predictSimRace(
  index: SimRaceIndex,
  race: Pick<RichBoatRace, "venue" | "entries" | "exhibition" | "hasRichRacelist">,
  options: { k?: number; tau?: number; alpha?: number } = {},
): TrifectaDistribution {
  const k = options.k ?? 250;
  const tau = options.tau ?? (index.mode === "rich" ? 3.2 : 2.6);
  const alpha = options.alpha ?? 25.0;
  const n = index.vectors.length;
  const courses = race.exhibition?.courses ?? [1, 2, 3, 4, 5, 6];
  const cToBoat = new Array<number>(7).fill(0);
  for (let i = 0; i < 6; i++) cToBoat[courses[i]] = i + 1;

  if (n === 0) {
    const dist: TrifectaDistribution = {};
    for (const [c1, c2, c3] of COURSE_TRIPLES) {
      dist[`${cToBoat[c1]}-${cToBoat[c2]}-${cToBoat[c3]}`] = 1 / 120;
    }
    return dist;
  }

  const q = buildSimRaceVector(race, index.venueStats, index.mode);
  const dim = q.length;
  const dists = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = index.vectors[i];
    let d2 = 0;
    for (let d = 0; d < dim; d++) {
      const diff = v[d] - q[d];
      d2 += diff * diff;
    }
    dists[i] = d2;
  }

  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => dists[a] - dists[b]);
  const topK = Math.min(k, n);
  const minD2 = dists[order[0]];
  const inv2Tau2 = 0.5 / (tau * tau);

  const weighted = new Float64Array(120);
  let wSum = 0;
  for (let j = 0; j < topK; j++) {
    const idx = order[j];
    const w = Math.exp(-(dists[idx] - minD2) * inv2Tau2);
    weighted[index.tripleIndices[idx]] += w;
    wSum += w;
  }

  const denom = wSum + alpha;
  const dist: TrifectaDistribution = {};
  for (let t = 0; t < 120; t++) {
    const [c1, c2, c3] = COURSE_TRIPLES[t];
    dist[`${cToBoat[c1]}-${cToBoat[c2]}-${cToBoat[c3]}`] =
      (weighted[t] + alpha * index.priorProbs[t]) / denom;
  }
  return dist;
}
