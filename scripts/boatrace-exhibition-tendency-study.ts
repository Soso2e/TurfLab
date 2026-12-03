import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export type RawRacelistEntry = {
  boat: number;
  racerId?: string;
  name?: string;
  grade: string;
  flyingCount: number;
  lateCount?: number;
  avgSt: number | null;
  nationalWinRate: number;
  localWinRate?: number;
  motor2Rate?: number;
};

export type RawBeforeInfo = {
  entries: Array<{ boat: number; course: number; st: string | null; flying: boolean }>;
  times: Record<string, number>;
  tilts?: Record<string, number>;
  weights?: Record<string, number>;
};

export type RawResult = {
  status: string;
  courses?: Array<{ boat: number; course: number; st: string | null; flying: boolean }>;
  finishes?: Array<{ boat: number; position: string | number }>;
  refundBoats?: number[];
  payouts?: Record<string, number>;
  popularity?: Record<string, number>;
};

export type RawRace = {
  id: string;
  date: string;
  venue: string;
  venueName?: string;
  number: number;
  racelist?: RawRacelistEntry[];
  beforeinfo?: RawBeforeInfo;
  result?: RawResult;
};

export type BoatRow = {
  boat: number;
  exCourse: number;
  acCourse: number | null;
  exFlying: boolean;
  exSt: number | null;
  acSt: number | null;
  exTime: number;
  timeRank: number;
  timeZ: number;
  tilt: number | null;
  grade: string;
  gradePt: number;
  flyingCount: number;
  avgSt: number | null;
  natWin: number;
  localWin: number;
  motor2: number;
  pos: number;
};

export type CleanRace = {
  id: string;
  date: string;
  venue: string;
  number: number;
  boats: BoatRow[];
  winnerBoat: number;
  winnerExCourse: number;
  payout: number | null;
  popularity: number | null;
  wakunariEx: boolean;
  courseMatch: boolean;
};

const GRADE_MAP: Record<string, number> = { B2: 0, B1: 1, A2: 2, A1: 3 };

export function parseSt(st: string | null | undefined, flying: boolean): number | null {
  if (!st || typeof st !== "string") return null;
  const s = st.trim();
  if (!s || s.startsWith("L")) return null;
  const m = s.match(/^(F)?\.(\d+)$/);
  if (!m) return null;
  const val = Number.parseInt(m[2], 10) / 100;
  return m[1] === "F" || flying ? -val : val;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function std(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length);
}

export function pearsonCorr(xs: number[], ys: number[]): number | null {
  if (xs.length !== ys.length || xs.length < 2) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < xs.length; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 0 ? num / denom : null;
}

export function wilson95(k: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const z = 1.959963984540054;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

export function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export function clusterBootstrap95<T>(
  clusters: T[],
  stat: (sample: T[]) => number | null,
  iterations = 1000,
  seed = 20261203,
): [number, number] | null {
  if (clusters.length < 2) return null;
  const rng = mulberry32(seed);
  const vals: number[] = [];
  const n = clusters.length;
  for (let i = 0; i < iterations; i++) {
    const sample: T[] = new Array(n);
    for (let j = 0; j < n; j++) {
      sample[j] = clusters[Math.floor(rng() * n)];
    }
    const v = stat(sample);
    if (v !== null && Number.isFinite(v)) vals.push(v);
  }
  if (vals.length < 20) return null;
  vals.sort((a, b) => a - b);
  return [vals[Math.floor(vals.length * 0.025)], vals[Math.floor(vals.length * 0.975)]];
}

export function parseBackfillRaces(rawRaces: RawRace[]) {
  const cleanRaces: CleanRace[] = [];
  let totalRaces = 0;
  let withCompleteBefore = 0;
  let officialRaces = 0;
  let exFActualF = 0;
  let exFAll = 0;
  let exNonFActualF = 0;
  let exNonFAll = 0;
  const stPairsAll: { ex: number; ac: number; avg: number; exF: boolean }[] = [];

  for (const r of rawRaces) {
    totalRaces++;
    const rl = r.racelist;
    const bi = r.beforeinfo;
    const res = r.result;
    const hasRL = Array.isArray(rl) && rl.length === 6;
    const hasBI =
      !!bi &&
      Array.isArray(bi.entries) &&
      bi.entries.length === 6 &&
      !!bi.times &&
      Object.keys(bi.times).length === 6 &&
      bi.entries.every((e) => e.course >= 1 && e.course <= 6 && typeof e.flying === "boolean");
    if (hasBI) withCompleteBefore++;

    const isOfficial = !!res && res.status === "official";
    if (isOfficial) officialRaces++;

    if (hasBI && hasRL && isOfficial && Array.isArray(res.courses) && res.courses.length === 6) {
      for (const e of bi.entries) {
        const ac = res.courses.find((c) => c.boat === e.boat);
        const info = rl.find((x) => x.boat === e.boat);
        if (!ac || !info) continue;
        if (e.flying) {
          exFAll++;
          if (ac.flying) exFActualF++;
        } else {
          exNonFAll++;
          if (ac.flying) exNonFActualF++;
        }
        const exS = parseSt(e.st, e.flying);
        const acS = parseSt(ac.st, ac.flying);
        if (exS !== null && acS !== null && acS >= 0 && info.avgSt !== null) {
          stPairsAll.push({ ex: exS, ac: acS, avg: info.avgSt, exF: e.flying });
        }
      }
    }

    const cleanFinish =
      isOfficial &&
      Array.isArray(res.finishes) &&
      res.finishes.length >= 6 &&
      (!res.refundBoats || res.refundBoats.length === 0) &&
      new Set(res.finishes.map((x) => String(x.position)).filter((p) => ["1", "2", "3", "4", "5", "6"].includes(p)))
        .size === 6;

    if (!hasRL || !hasBI || !cleanFinish) continue;

    const courseSet = new Set(bi.entries.map((e) => e.course));
    if (courseSet.size !== 6) continue;

    const times = bi.entries.map((e) => bi.times[String(e.boat)]);
    if (times.some((t) => typeof t !== "number" || !Number.isFinite(t))) continue;
    const tMean = mean(times);
    const tStd = std(times) || 1;
    const sortedTimes = [...times].sort((a, b) => a - b);

    const boats: BoatRow[] = bi.entries
      .map((e) => {
        const info = rl.find((x) => x.boat === e.boat)!;
        const fin = res.finishes!.find((x) => x.boat === e.boat)!;
        const ac = (res.courses ?? []).find((c) => c.boat === e.boat);
        const exTime = bi.times[String(e.boat)];
        return {
          boat: e.boat,
          exCourse: e.course,
          acCourse: ac ? ac.course : null,
          exFlying: e.flying,
          exSt: parseSt(e.st, e.flying),
          acSt: ac ? parseSt(ac.st, ac.flying) : null,
          exTime,
          timeRank: sortedTimes.indexOf(exTime) + 1,
          timeZ: (exTime - tMean) / tStd,
          tilt: bi.tilts && typeof bi.tilts[String(e.boat)] === "number" ? bi.tilts[String(e.boat)] : null,
          grade: info.grade,
          gradePt: GRADE_MAP[info.grade] ?? 1,
          flyingCount: info.flyingCount ?? 0,
          avgSt: info.avgSt ?? null,
          natWin: info.nationalWinRate ?? 0,
          localWin: info.localWinRate ?? 0,
          motor2: info.motor2Rate ?? 0,
          pos: Number.parseInt(String(fin.position), 10),
        };
      })
      .sort((a, b) => a.boat - b.boat);

    const winner = boats.find((b) => b.pos === 1);
    if (!winner) continue;

    const payoutVal = res.payouts ? Object.values(res.payouts)[0] : null;
    const popVal = res.popularity ? Object.values(res.popularity)[0] : null;

    cleanRaces.push({
      id: r.id,
      date: r.date,
      venue: r.venue,
      number: r.number,
      boats,
      winnerBoat: winner.boat,
      winnerExCourse: winner.exCourse,
      payout: typeof payoutVal === "number" ? payoutVal : null,
      popularity: typeof popVal === "number" ? popVal : null,
      wakunariEx: boats.every((b) => b.boat === b.exCourse),
      courseMatch: boats.every((b) => b.acCourse !== null && b.exCourse === b.acCourse),
    });
  }

  return {
    audit: {
      totalRaces,
      withCompleteBefore,
      officialRaces,
      cleanRaces: cleanRaces.length,
      actualFlyingRate: {
        exF: { count: exFActualF, total: exFAll, rate: exFAll ? exFActualF / exFAll : 0 },
        exNonF: { count: exNonFActualF, total: exNonFAll, rate: exNonFAll ? exNonFActualF / exNonFAll : 0 },
      },
      stCorrelations: {
        n: stPairsAll.length,
        exStVsActualSt: pearsonCorr(
          stPairsAll.map((x) => x.ex),
          stPairsAll.map((x) => x.ac),
        ),
        exStNonFVsActualSt: pearsonCorr(
          stPairsAll.filter((x) => !x.exF).map((x) => x.ex),
          stPairsAll.filter((x) => !x.exF).map((x) => x.ac),
        ),
        avgStVsActualSt: pearsonCorr(
          stPairsAll.map((x) => x.avg),
          stPairsAll.map((x) => x.ac),
        ),
      },
    },
    cleanRaces,
  };
}

function summarizeBoats(list: BoatRow[]) {
  const n = list.length;
  if (!n) {
    return { n: 0, p1: 0, p2: 0, p3: 0, pTop3: 0, pOut: 0, meanAcSt: null, meanAvgSt: null, meanNatWin: null };
  }
  const c1 = list.filter((b) => b.pos === 1).length;
  const c2 = list.filter((b) => b.pos === 2).length;
  const c3 = list.filter((b) => b.pos === 3).length;
  const acSts = list.filter((b) => b.acSt !== null && b.acSt >= 0).map((b) => b.acSt!);
  const avgSts = list.filter((b) => b.avgSt !== null).map((b) => b.avgSt!);
  return {
    n,
    p1: c1 / n,
    p2: c2 / n,
    p3: c3 / n,
    pTop3: (c1 + c2 + c3) / n,
    pOut: (n - c1 - c2 - c3) / n,
    meanAcSt: acSts.length ? mean(acSts) : null,
    meanAvgSt: avgSts.length ? mean(avgSts) : null,
    meanNatWin: mean(list.map((b) => b.natWin)),
  };
}

function summarizeRaces(list: CleanRace[]) {
  const n = list.length;
  if (!n) return { n: 0, b1Win: 0, exC1Win: 0, medPayout: null, manRate: 0, courseMatchRate: 0, winByExCourse: {} };
  const payouts = list.map((r) => r.payout).filter((p): p is number => p !== null).sort((a, b) => a - b);
  const winByExCourse: Record<string, number> = {};
  for (let c = 1; c <= 6; c++) {
    winByExCourse[`C${c}`] = list.filter((r) => r.winnerExCourse === c).length / n;
  }
  return {
    n,
    b1Win: list.filter((r) => r.winnerBoat === 1).length / n,
    exC1Win: list.filter((r) => r.winnerExCourse === 1).length / n,
    medPayout: payouts.length ? payouts[Math.floor(payouts.length / 2)] : null,
    manRate: payouts.length ? payouts.filter((p) => p >= 10000).length / payouts.length : 0,
    courseMatchRate: list.filter((r) => r.courseMatch).length / n,
    winByExCourse,
  };
}

function stratifiedDiff(
  races: CleanRace[],
  strataFn: (b: BoatRow) => string,
  treatFn: (b: BoatRow) => boolean,
  minPerCell = 3,
) {
  // Pre-aggregate cell counts per cluster (date/venue) for fast bootstrap
  type CellAcc = {
    tn: number;
    t1: number;
    t2: number;
    t3: number;
    tOut: number;
    tStSum: number;
    tStN: number;
    cn: number;
    c1: number;
    c2: number;
    c3: number;
    cOut: number;
    cStSum: number;
    cStN: number;
  };
  const keyToIdx = new Map<string, number>();
  const clusterEntries = new Map<string, Map<number, CellAcc>>();

  for (const r of races) {
    const ck = `${r.date}/${r.venue}`;
    let cmap = clusterEntries.get(ck);
    if (!cmap) {
      cmap = new Map<number, CellAcc>();
      clusterEntries.set(ck, cmap);
    }
    for (const b of r.boats) {
      const sk = strataFn(b);
      let idx = keyToIdx.get(sk);
      if (idx === undefined) {
        idx = keyToIdx.size;
        keyToIdx.set(sk, idx);
      }
      let acc = cmap.get(idx);
      if (!acc) {
        acc = { tn: 0, t1: 0, t2: 0, t3: 0, tOut: 0, tStSum: 0, tStN: 0, cn: 0, c1: 0, c2: 0, c3: 0, cOut: 0, cStSum: 0, cStN: 0 };
        cmap.set(idx, acc);
      }
      const isT = treatFn(b);
      if (isT) {
        acc.tn++;
        if (b.pos === 1) acc.t1++;
        else if (b.pos === 2) acc.t2++;
        else if (b.pos === 3) acc.t3++;
        else acc.tOut++;
        if (b.acSt !== null && b.acSt >= 0) {
          acc.tStSum += b.acSt;
          acc.tStN++;
        }
      } else {
        acc.cn++;
        if (b.pos === 1) acc.c1++;
        else if (b.pos === 2) acc.c2++;
        else if (b.pos === 3) acc.c3++;
        else acc.cOut++;
        if (b.acSt !== null && b.acSt >= 0) {
          acc.cStSum += b.acSt;
          acc.cStN++;
        }
      }
    }
  }

  const numCells = keyToIdx.size;
  const clusterList = [...clusterEntries.values()].map((m) => [...m.entries()]);

  const calcFromClusters = (sample: Array<Array<[number, CellAcc]>>) => {
    const tn = new Float64Array(numCells);
    const t1 = new Float64Array(numCells);
    const t2 = new Float64Array(numCells);
    const t3 = new Float64Array(numCells);
    const tOut = new Float64Array(numCells);
    const tStSum = new Float64Array(numCells);
    const tStN = new Float64Array(numCells);
    const cn = new Float64Array(numCells);
    const c1 = new Float64Array(numCells);
    const c2 = new Float64Array(numCells);
    const c3 = new Float64Array(numCells);
    const cOut = new Float64Array(numCells);
    const cStSum = new Float64Array(numCells);
    const cStN = new Float64Array(numCells);

    for (const entries of sample) {
      for (const [idx, a] of entries) {
        tn[idx] += a.tn;
        t1[idx] += a.t1;
        t2[idx] += a.t2;
        t3[idx] += a.t3;
        tOut[idx] += a.tOut;
        tStSum[idx] += a.tStSum;
        tStN[idx] += a.tStN;
        cn[idx] += a.cn;
        c1[idx] += a.c1;
        c2[idx] += a.c2;
        c3[idx] += a.c3;
        cOut[idx] += a.cOut;
        cStSum[idx] += a.cStSum;
        cStN[idx] += a.cStN;
      }
    }

    let wSum = 0;
    let d1 = 0;
    let d2 = 0;
    let d3 = 0;
    let dOut = 0;
    let dAcSt = 0;
    let wSt = 0;
    for (let i = 0; i < numCells; i++) {
      if (tn[i] < minPerCell || cn[i] < minPerCell) continue;
      const w = tn[i];
      wSum += w;
      d1 += w * (t1[i] / tn[i] - c1[i] / cn[i]);
      d2 += w * (t2[i] / tn[i] - c2[i] / cn[i]);
      d3 += w * (t3[i] / tn[i] - c3[i] / cn[i]);
      dOut += w * (tOut[i] / tn[i] - cOut[i] / cn[i]);
      if (tStN[i] > 0 && cStN[i] > 0) {
        wSt += w;
        dAcSt += w * (tStSum[i] / tStN[i] - cStSum[i] / cStN[i]);
      }
    }
    if (!wSum) return null;
    return {
      treatedN: wSum,
      diff1: d1 / wSum,
      diff2: d2 / wSum,
      diff3: d3 / wSum,
      diffOut: dOut / wSum,
      diffAcSt: wSt ? dAcSt / wSt : null,
    };
  };

  const point = calcFromClusters(clusterList);
  const ci1 = clusterBootstrap95(clusterList, (s) => calcFromClusters(s)?.diff1 ?? null, 1000, 101);
  const ciTop3 = clusterBootstrap95(
    clusterList,
    (s) => {
      const res = calcFromClusters(s);
      return res ? -res.diffOut : null;
    },
    1000,
    102,
  );

  return { point, ci1, ciTop3 };
}

// ---------- Conditional Logit (6-boat softmax) ----------

export type ModelKey =
  | "program_only"
  | "plus_ex_course"
  | "plus_ex_time"
  | "plus_ex_flying"
  | "plus_ex_st"
  | "plus_tilt"
  | "exhibition_full"
  | "exhibition_only";

export const MODEL_KEYS: ModelKey[] = [
  "program_only",
  "plus_ex_course",
  "plus_ex_time",
  "plus_ex_flying",
  "plus_ex_st",
  "plus_tilt",
  "exhibition_full",
  "exhibition_only",
];

function zScores(vals: number[]): number[] {
  const m = mean(vals);
  const s = std(vals) || 1;
  return vals.map((v) => (v - m) / s);
}

export function buildRaceFeatures(race: CleanRace, model: ModelKey): number[][] {
  const boats = race.boats; // sorted by boat 1..6
  const natZ = zScores(boats.map((b) => b.natWin));
  const avgStRaw = boats.map((b) => b.avgSt ?? 0.17);
  const avgStZ = zScores(avgStRaw);
  const motorZ = zScores(boats.map((b) => b.motor2));
  const exStVals = boats.map((b) => (b.exSt !== null ? b.exSt : 0.15));
  const exStMean = mean(exStVals);

  const byCourse = new Map<number, BoatRow>();
  for (const b of boats) byCourse.set(b.exCourse, b);

  return boats.map((b, idx) => {
    const boatDummies = [2, 3, 4, 5, 6].map((k) => Number(b.boat === k));
    const localDiff = b.localWin > 0 ? b.localWin - b.natWin : 0;
    const program = [
      ...boatDummies,
      b.gradePt,
      natZ[idx],
      b.natWin,
      localDiff,
      avgStZ[idx],
      motorZ[idx],
      Number(b.flyingCount >= 1),
    ];

    const exCourseDummies = [2, 3, 4, 5, 6].map((k) => Number(b.exCourse === k));
    const exCourseFeat = [...exCourseDummies, Number(!race.wakunariEx && b.boat === 1)];

    const exTimeFeat = [b.timeZ, Number(b.timeRank === 1), Number(b.timeRank >= 5)];

    const exFlyingShallow = Number(b.exFlying && b.exSt !== null && b.exSt > -0.10);
    const exFlyingDeep = Number(b.exFlying && b.exSt !== null && b.exSt <= -0.10);
    const exFlyingFeat = [Number(b.exFlying), exFlyingShallow, exFlyingDeep];

    const exStRel = (b.exSt !== null ? b.exSt : exStMean) - exStMean;
    const exStSlow = Number(!b.exFlying && b.exSt !== null && b.exSt >= 0.20);
    const inner = byCourse.get(b.exCourse - 1);
    const outer = byCourse.get(b.exCourse + 1);
    const diffInner = inner && inner.exSt !== null && b.exSt !== null ? inner.exSt - b.exSt : 0;
    const diffOuter = outer && outer.exSt !== null && b.exSt !== null ? outer.exSt - b.exSt : 0;
    const exStFeat = [Number(b.exFlying), exStDeepOrZero(b), exStRel, exStSlow, diffInner, diffOuter];

    const tiltVal = b.tilt ?? 0;
    const tiltFeat = [tiltVal, Number(b.exCourse >= 4 && tiltVal >= 0.5)];

    switch (model) {
      case "program_only":
        return program;
      case "plus_ex_course":
        return [...program, ...exCourseFeat];
      case "plus_ex_time":
        return [...program, ...exTimeFeat];
      case "plus_ex_flying":
        return [...program, ...exFlyingFeat];
      case "plus_ex_st":
        return [...program, ...exStFeat];
      case "plus_tilt":
        return [...program, ...tiltFeat];
      case "exhibition_full":
        return [...program, ...exCourseFeat, ...exTimeFeat, ...exStFeat, ...tiltFeat];
      case "exhibition_only":
        return [...boatDummies, ...exCourseFeat, ...exTimeFeat, ...exStFeat, ...tiltFeat];
    }
  });
}

function exStDeepOrZero(b: BoatRow): number {
  return Number(b.exFlying && b.exSt !== null && b.exSt <= -0.10);
}

export type FittedSoftmax = {
  weights: number[];
  means: number[];
  stds: number[];
};

export function softmax6(scores: number[]): number[] {
  const maxS = Math.max(...scores);
  const exps = scores.map((s) => Math.exp(s - maxS));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

export function fitConditionalLogit(
  samples: Array<{ feats: number[][]; winnerIdx: number }>,
  l2 = 0.02,
  maxIter = 120,
  initWeights?: number[],
): FittedSoftmax {
  const n = samples.length;
  const d = samples[0].feats[0].length;
  const means = new Array<number>(d).fill(0);
  const stds = new Array<number>(d).fill(0);
  const totalRows = n * 6;
  for (let sIdx = 0; sIdx < n; sIdx++) {
    const f = samples[sIdx].feats;
    for (let i = 0; i < 6; i++) {
      const row = f[i];
      for (let j = 0; j < d; j++) means[j] += row[j];
    }
  }
  for (let j = 0; j < d; j++) means[j] /= totalRows;
  for (let sIdx = 0; sIdx < n; sIdx++) {
    const f = samples[sIdx].feats;
    for (let i = 0; i < 6; i++) {
      const row = f[i];
      for (let j = 0; j < d; j++) {
        const diff = row[j] - means[j];
        stds[j] += diff * diff;
      }
    }
  }
  for (let j = 0; j < d; j++) {
    stds[j] = Math.sqrt(stds[j] / totalRows) || 1;
  }

  const X = new Float64Array(n * 6 * d);
  const winners = new Int32Array(n);
  for (let sIdx = 0; sIdx < n; sIdx++) {
    winners[sIdx] = samples[sIdx].winnerIdx;
    const f = samples[sIdx].feats;
    const baseS = sIdx * 6 * d;
    for (let i = 0; i < 6; i++) {
      const row = f[i];
      const baseR = baseS + i * d;
      for (let j = 0; j < d; j++) {
        const z = (row[j] - means[j]) / stds[j];
        X[baseR + j] = z > 5 ? 5 : z < -5 ? -5 : z;
      }
    }
  }

  const w = new Float64Array(d);
  if (initWeights && initWeights.length === d) {
    for (let j = 0; j < d; j++) w[j] = initWeights[j];
  }
  const grad = new Float64Array(d);
  const nextW = new Float64Array(d);
  const scores = new Float64Array(6);
  const exps = new Float64Array(6);

  const evalObjGrad = (weights: Float64Array, outGrad: Float64Array): number => {
    outGrad.fill(0);
    let loss = 0;
    for (let sIdx = 0; sIdx < n; sIdx++) {
      const baseS = sIdx * 6 * d;
      let maxS = -Infinity;
      for (let i = 0; i < 6; i++) {
        let dot = 0;
        const baseR = baseS + i * d;
        for (let j = 0; j < d; j++) dot += weights[j] * X[baseR + j];
        scores[i] = dot;
        if (dot > maxS) maxS = dot;
      }
      let sumE = 0;
      for (let i = 0; i < 6; i++) {
        const e = Math.exp(scores[i] - maxS);
        exps[i] = e;
        sumE += e;
      }
      const win = winners[sIdx];
      const pWin = exps[win] / sumE;
      loss -= Math.log(pWin > 1e-12 ? pWin : 1e-12);
      for (let i = 0; i < 6; i++) {
        const err = exps[i] / sumE - (i === win ? 1 : 0);
        const baseR = baseS + i * d;
        for (let j = 0; j < d; j++) outGrad[j] += err * X[baseR + j];
      }
    }
    loss /= n;
    for (let j = 0; j < d; j++) {
      loss += 0.5 * l2 * weights[j] * weights[j];
      outGrad[j] = outGrad[j] / n + l2 * weights[j];
    }
    return loss;
  };

  let curLoss = evalObjGrad(w, grad);
  const nextGrad = new Float64Array(d);
  let step = 1.0;
  for (let iter = 0; iter < maxIter; iter++) {
    let gradSq = 0;
    for (let j = 0; j < d; j++) gradSq += grad[j] * grad[j];
    if (gradSq < 1e-10) break;
    let accepted = false;
    for (let tries = 0; tries < 15; tries++) {
      for (let j = 0; j < d; j++) nextW[j] = w[j] - step * grad[j];
      const nLoss = evalObjGrad(nextW, nextGrad);
      if (nLoss <= curLoss - 1e-4 * step * gradSq) {
        w.set(nextW);
        grad.set(nextGrad);
        curLoss = nLoss;
        step = Math.min(2.5, step * 1.25);
        accepted = true;
        break;
      }
      step *= 0.5;
    }
    if (!accepted) break;
  }

  return { weights: Array.from(w), means, stds };
}

export function predictConditionalLogit(model: FittedSoftmax, feats: number[][]): number[] {
  const d = model.weights.length;
  const scores = feats.map((row) => {
    let dot = 0;
    for (let j = 0; j < d; j++) {
      const z = Math.max(-5, Math.min(5, (row[j] - model.means[j]) / model.stds[j]));
      dot += model.weights[j] * z;
    }
    return dot;
  });
  return softmax6(scores);
}

export function runStudy(backfillDir: string, minTrainDays = 10) {
  const files = readdirSync(backfillDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const rawRaces: RawRace[] = [];
  for (const f of files) {
    const parsed = JSON.parse(readFileSync(path.join(backfillDir, f), "utf8")) as { races?: RawRace[] };
    for (const r of parsed.races ?? []) rawRaces.push(r);
  }

  const { audit, cleanRaces } = parseBackfillRaces(rawRaces);
  const allBoats = cleanRaces.flatMap((r) => r.boats);

  // 1. Exhibition Flying analysis
  const exFOverall = {
    exF: summarizeBoats(allBoats.filter((b) => b.exFlying)),
    exNonF: summarizeBoats(allBoats.filter((b) => !b.exFlying)),
  };
  const exFByCourse = [1, 2, 3, 4, 5, 6].map((c) => {
    const f = summarizeBoats(allBoats.filter((b) => b.exCourse === c && b.exFlying));
    const nf = summarizeBoats(allBoats.filter((b) => b.exCourse === c && !b.exFlying));
    return { course: c, exF: f, exNonF: nf, diff1: f.p1 - nf.p1, diffTop3: f.pTop3 - nf.pTop3 };
  });

  const winBin = (w: number) => (w < 4 ? "0-4" : w < 5 ? "4-5" : w < 6 ? "5-6" : w < 7 ? "6-7" : "7+");
  const exFStratCourseGrade = stratifiedDiff(cleanRaces, (b) => `${b.exCourse}|${b.grade}`, (b) => b.exFlying);
  const exFStratCourseGradeWin = stratifiedDiff(
    cleanRaces,
    (b) => `${b.exCourse}|${b.grade}|${winBin(b.natWin)}`,
    (b) => b.exFlying,
  );

  const exFByFlyingCount = [0, 1].map((fc) => {
    const subRaces = cleanRaces.map((r) => ({
      ...r,
      boats: r.boats.filter((b) => (fc === 0 ? b.flyingCount === 0 : b.flyingCount >= 1)),
    }));
    const subBoats = subRaces.flatMap((r) => r.boats);
    const strat = stratifiedDiff(subRaces, (b) => `${b.exCourse}|${b.grade}`, (b) => b.exFlying, 2);
    return {
      group: fc === 0 ? "flyingCount=0" : "flyingCount>=1",
      exF: summarizeBoats(subBoats.filter((b) => b.exFlying)),
      exNonF: summarizeBoats(subBoats.filter((b) => !b.exFlying)),
      stratifiedCourseGrade: strat,
    };
  });

  const stBuckets: Array<[string, (b: BoatRow) => boolean]> = [
    ["F.10+", (b) => b.exFlying && b.exSt !== null && b.exSt <= -0.10],
    ["F.06-.09", (b) => b.exFlying && b.exSt !== null && b.exSt > -0.10 && b.exSt <= -0.06],
    ["F.03-.05", (b) => b.exFlying && b.exSt !== null && b.exSt > -0.06 && b.exSt <= -0.03],
    ["F.01-.02", (b) => b.exFlying && b.exSt !== null && b.exSt > -0.03 && b.exSt < 0],
    [".00-.05", (b) => !b.exFlying && b.exSt !== null && b.exSt >= 0 && b.exSt <= 0.05],
    [".06-.10", (b) => !b.exFlying && b.exSt !== null && b.exSt > 0.05 && b.exSt <= 0.10],
    [".11-.15", (b) => !b.exFlying && b.exSt !== null && b.exSt > 0.10 && b.exSt <= 0.15],
    [".16-.25", (b) => !b.exFlying && b.exSt !== null && b.exSt > 0.15 && b.exSt <= 0.25],
    [".26+", (b) => !b.exFlying && b.exSt !== null && b.exSt > 0.25],
  ];
  const byStBucket = stBuckets.map(([label, fn]) => ({ label, ...summarizeBoats(allBoats.filter(fn)) }));

  // 2. Exhibition tendencies & race patterns
  const timeRankByCourse = [1, 2, 3, 4, 5, 6].map((c) => ({
    course: c,
    ranks: [1, 2, 3, 4, 5, 6].map((rk) => {
      const sub = allBoats.filter((b) => b.exCourse === c && b.timeRank === rk);
      return { rank: rk, ...summarizeBoats(sub) };
    }),
  }));

  const timeTop1Strat = stratifiedDiff(
    cleanRaces,
    (b) => `${b.exCourse}|${b.grade}|${winBin(b.natWin)}`,
    (b) => b.timeRank === 1,
  );

  const entryPatterns = {
    wakunari: summarizeRaces(cleanRaces.filter((r) => r.wakunariEx)),
    nonWakunari: summarizeRaces(cleanRaces.filter((r) => !r.wakunariEx)),
    boat1MovedOut: summarizeRaces(cleanRaces.filter((r) => r.boats.find((b) => b.boat === 1)!.exCourse >= 2)),
  };

  const exFCountPatterns = [0, 1, 2, 3].map((k) => ({
    label: k === 3 ? "3+" : String(k),
    ...summarizeRaces(
      cleanRaces.filter((r) => {
        const cnt = r.boats.filter((b) => b.exFlying).length;
        return k === 3 ? cnt >= 3 : cnt === k;
      }),
    ),
  }));

  const cBy = (r: CleanRace, c: number) => r.boats.find((b) => b.exCourse === c)!;
  const slitPatterns = {
    baseline: summarizeRaces(cleanRaces),
    c2Dent: summarizeRaces(
      cleanRaces.filter((r) => {
        const c1 = cBy(r, 1),
          c2 = cBy(r, 2),
          c3 = cBy(r, 3);
        return c1.exSt !== null && c2.exSt !== null && c3.exSt !== null && c2.exSt - c1.exSt >= 0.06 && c2.exSt - c3.exSt >= 0.06;
      }),
    ),
    c3Dent: summarizeRaces(
      cleanRaces.filter((r) => {
        const c2 = cBy(r, 2),
          c3 = cBy(r, 3),
          c4 = cBy(r, 4);
        return c2.exSt !== null && c3.exSt !== null && c4.exSt !== null && c3.exSt - c2.exSt >= 0.06 && c3.exSt - c4.exSt >= 0.06;
      }),
    ),
    c4FasterThanC3: summarizeRaces(
      cleanRaces.filter((r) => {
        const c3 = cBy(r, 3),
          c4 = cBy(r, 4);
        return c3.exSt !== null && c4.exSt !== null && c3.exSt - c4.exSt >= 0.08;
      }),
    ),
    dashFaster: summarizeRaces(
      cleanRaces.filter((r) => {
        const slow = r.boats.filter((b) => b.exCourse <= 3).map((b) => b.exSt);
        const dash = r.boats.filter((b) => b.exCourse >= 4).map((b) => b.exSt);
        if (slow.some((x) => x === null) || dash.some((x) => x === null)) return false;
        return mean(slow as number[]) - mean(dash as number[]) >= 0.05;
      }),
    ),
    slowFaster: summarizeRaces(
      cleanRaces.filter((r) => {
        const slow = r.boats.filter((b) => b.exCourse <= 3).map((b) => b.exSt);
        const dash = r.boats.filter((b) => b.exCourse >= 4).map((b) => b.exSt);
        if (slow.some((x) => x === null) || dash.some((x) => x === null)) return false;
        return mean(dash as number[]) - mean(slow as number[]) >= 0.05;
      }),
    ),
    c1Slow20: summarizeRaces(
      cleanRaces.filter((r) => {
        const c1 = cBy(r, 1);
        return !c1.exFlying && c1.exSt !== null && c1.exSt >= 0.20;
      }),
    ),
    c1Fast05: summarizeRaces(
      cleanRaces.filter((r) => {
        const c1 = cBy(r, 1);
        return !c1.exFlying && c1.exSt !== null && c1.exSt >= 0 && c1.exSt <= 0.05;
      }),
    ),
    c1ExF: summarizeRaces(cleanRaces.filter((r) => cBy(r, 1).exFlying)),
    c1StrongCombo: summarizeRaces(
      cleanRaces.filter((r) => {
        const c1 = cBy(r, 1);
        return c1.timeRank <= 2 && c1.exSt !== null && c1.exSt <= 0.08;
      }),
    ),
    c1WeakCombo: summarizeRaces(
      cleanRaces.filter((r) => {
        const c1 = cBy(r, 1);
        return c1.timeRank >= 5 && c1.exSt !== null && c1.exSt >= 0.15;
      }),
    ),
  };

  const tiltPatterns = [-0.5, 0, 0.5].map((t) => {
    const fn = (b: BoatRow) => (t === 0.5 ? b.tilt !== null && b.tilt >= 0.5 : b.tilt === t);
    return {
      tilt: t === 0.5 ? ">=0.5" : String(t),
      all: summarizeBoats(allBoats.filter(fn)),
      outer46: summarizeBoats(allBoats.filter((b) => b.exCourse >= 4 && fn(b))),
    };
  });
  const outerTiltStrat = stratifiedDiff(
    cleanRaces.map((r) => ({ ...r, boats: r.boats.filter((b) => b.exCourse >= 4) })),
    (b) => `${b.exCourse}|${b.grade}|${winBin(b.natWin)}`,
    (b) => b.tilt !== null && b.tilt >= 0.5,
  );

  // 3. Expanding-window time-series model comparison
  const days = [...new Set(cleanRaces.map((r) => r.date))].sort();
  const evalDays = days.slice(minTrainDays);

  type PredRecord = {
    date: string;
    venue: string;
    winnerIdx: number;
    probs: Record<ModelKey, number[]>;
  };
  const preds: PredRecord[] = [];

  const prevWeights = {} as Partial<Record<ModelKey, number[]>>;
  const featCache = new Map<string, Record<ModelKey, number[][]>>();
  for (const r of cleanRaces) {
    const rec = {} as Record<ModelKey, number[][]>;
    for (const m of MODEL_KEYS) rec[m] = buildRaceFeatures(r, m);
    featCache.set(r.id, rec);
  }

  for (const day of evalDays) {
    const trainRaces = cleanRaces.filter((r) => r.date < day);
    const testRaces = cleanRaces.filter((r) => r.date === day);
    if (!trainRaces.length || !testRaces.length) continue;

    const fitted = {} as Record<ModelKey, FittedSoftmax>;
    for (const m of MODEL_KEYS) {
      const trainSamples = trainRaces.map((r) => ({
        feats: featCache.get(r.id)![m],
        winnerIdx: r.winnerBoat - 1,
      }));
      fitted[m] = fitConditionalLogit(trainSamples, 0.02, 120, prevWeights[m]);
      prevWeights[m] = fitted[m].weights;
    }

    for (const r of testRaces) {
      const probs = {} as Record<ModelKey, number[]>;
      for (const m of MODEL_KEYS) {
        probs[m] = predictConditionalLogit(fitted[m], featCache.get(r.id)![m]);
      }
      preds.push({ date: r.date, venue: r.venue, winnerIdx: r.winnerBoat - 1, probs });
    }
  }

  const evalMetrics = (list: PredRecord[], m: ModelKey) => {
    const n = list.length;
    let ll = 0;
    let top1 = 0;
    let b1LL = 0;
    let b1Brier = 0;
    for (const r of list) {
      const p = r.probs[m];
      ll -= Math.log(Math.max(1e-12, p[r.winnerIdx]));
      const best = p.indexOf(Math.max(...p));
      if (best === r.winnerIdx) top1++;
      const y1 = r.winnerIdx === 0 ? 1 : 0;
      const p1 = Math.max(1e-12, Math.min(1 - 1e-12, p[0]));
      b1LL -= y1 * Math.log(p1) + (1 - y1) * Math.log(1 - p1);
      b1Brier += (p1 - y1) ** 2;
    }
    return {
      n,
      winLogLoss: ll / n,
      top1Accuracy: top1 / n,
      boat1WinLogLoss: b1LL / n,
      boat1WinBrier: b1Brier / n,
    };
  };

  const predByCluster = new Map<string, PredRecord[]>();
  for (const p of preds) {
    const k = `${p.date}/${p.venue}`;
    const arr = predByCluster.get(k);
    if (arr) arr.push(p);
    else predByCluster.set(k, [p]);
  }
  const predClusters = [...predByCluster.values()];

  const modelComparison = Object.fromEntries(
    MODEL_KEYS.map((m) => {
      const met = evalMetrics(preds, m);
      if (m === "program_only") {
        return [m, { ...met, vsProgramWinLL: null, vsProgramBoat1LL: null }];
      }
      const deltaLL = met.winLogLoss - evalMetrics(preds, "program_only").winLogLoss;
      const ciLL = clusterBootstrap95(
        predClusters,
        (s) => {
          const flat = s.flat();
          return evalMetrics(flat, m).winLogLoss - evalMetrics(flat, "program_only").winLogLoss;
        },
        1000,
        200 + MODEL_KEYS.indexOf(m),
      );
      const deltaB1 = met.boat1WinLogLoss - evalMetrics(preds, "program_only").boat1WinLogLoss;
      const ciB1 = clusterBootstrap95(
        predClusters,
        (s) => {
          const flat = s.flat();
          return evalMetrics(flat, m).boat1WinLogLoss - evalMetrics(flat, "program_only").boat1WinLogLoss;
        },
        1000,
        300 + MODEL_KEYS.indexOf(m),
      );
      return [
        m,
        {
          ...met,
          vsProgramWinLL: { delta: deltaLL, ci95: ciLL },
          vsProgramBoat1LL: { delta: deltaB1, ci95: ciB1 },
        },
      ];
    }),
  );

  // Final full-data weights for interpretability
  const fullModel = fitConditionalLogit(
    cleanRaces.map((r) => ({ feats: buildRaceFeatures(r, "exhibition_full"), winnerIdx: r.winnerBoat - 1 })),
    0.02,
    200,
  );
  const fullFeatureNames = [
    "boat2",
    "boat3",
    "boat4",
    "boat5",
    "boat6",
    "gradePt",
    "natWinZ",
    "natWin",
    "localWinDiff",
    "avgStZ",
    "motor2Z",
    "flyingCount>=1",
    "exCourse2",
    "exCourse3",
    "exCourse4",
    "exCourse5",
    "exCourse6",
    "boat1NonWakunari",
    "exTimeZ",
    "exTimeRank1",
    "exTimeRank56",
    "exFlying",
    "exFlyingDeep10+",
    "exStRel",
    "exStSlow20+",
    "exStDiffInner",
    "exStDiffOuter",
    "tilt",
    "outerTilt>=0.5",
  ];
  const fullWeights = Object.fromEntries(fullFeatureNames.map((name, i) => [name, fullModel.weights[i]]));

  return {
    meta: {
      files: files.length,
      dateFrom: days[0] ?? null,
      dateTo: days[days.length - 1] ?? null,
      minTrainDays,
      evalDays: evalDays.length,
      evalRaces: preds.length,
      evalClusters: predClusters.length,
    },
    audit,
    exhibitionFlying: {
      overall: exFOverall,
      byCourse: exFByCourse,
      stratifiedCourseGrade: exFStratCourseGrade,
      stratifiedCourseGradeWin: exFStratCourseGradeWin,
      byFlyingCount: exFByFlyingCount,
      byStBucket,
    },
    exhibitionTendencies: {
      timeRankByCourse,
      timeTop1Stratified: timeTop1Strat,
      entryPatterns,
      exFCountPatterns,
      slitPatterns,
      tiltPatterns,
      outerTiltStratified: outerTiltStrat,
    },
    timeSeriesModels: {
      comparison: modelComparison,
      fullModelStandardizedWeights: fullWeights,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const backfillDir = process.argv[2];
  const outPath = process.argv[3];
  if (!backfillDir) {
    console.error("Usage: tsx scripts/boatrace-exhibition-tendency-study.ts <backfill-dir> [out.json]");
    process.exit(1);
  }
  const result = runStudy(backfillDir);
  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    console.log(`Wrote report JSON to ${outPath}`);
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}
