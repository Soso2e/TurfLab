// ハイブリッドアンサンブル・2点買い目選定・予測可能性評価・モデル間コンセンサス選別（研究専用）。
// オッズ・人気は一切使用しない。
import type { ModelPrediction, TrifectaDistribution } from "./types";

export function blendDistributions(
  items: readonly { dist: TrifectaDistribution; weight: number }[],
): TrifectaDistribution {
  const out: TrifectaDistribution = {};
  let wSum = 0;
  for (const item of items) {
    if (item.weight <= 0) continue;
    wSum += item.weight;
    for (const [k, v] of Object.entries(item.dist)) {
      out[k] = (out[k] ?? 0) + v * item.weight;
    }
  }
  if (wSum > 0) {
    for (const k of Object.keys(out)) out[k] /= wSum;
  }
  return out;
}

export function summarizeDistribution(dist: TrifectaDistribution): ModelPrediction {
  const entries = Object.entries(dist).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top2Simple: [string, string] = [entries[0]?.[0] ?? "1-2-3", entries[1]?.[0] ?? "1-3-2"];

  const p1 = new Float64Array(7);
  let ent = 0;
  for (const [k, p] of entries) {
    const b1 = Number(k.split("-")[0]);
    if (b1 >= 1 && b1 <= 6) p1[b1] += p;
    if (p > 1e-12) ent -= p * Math.log(p);
  }

  let bestHead = 1;
  let bestHeadProb = -1;
  for (let b = 1; b <= 6; b++) {
    if (p1[b] > bestHeadProb) {
      bestHeadProb = p1[b];
      bestHead = b;
    }
  }
  const headPrefix = `${bestHead}-`;
  const headEntries = entries.filter(([k]) => k.startsWith(headPrefix));
  const top2HeadFixed: [string, string] = [
    headEntries[0]?.[0] ?? top2Simple[0],
    headEntries[1]?.[0] ?? top2Simple[1],
  ];
  const top2Prob = (dist[top2HeadFixed[0]] ?? 0) + (dist[top2HeadFixed[1]] ?? 0);

  return {
    distribution: dist,
    top2HeadFixed,
    top2Simple,
    top2Prob,
    top1HeadProb: Math.max(0, bestHeadProb),
    entropy: ent,
  };
}

export function jensenShannonDivergence(p: TrifectaDistribution, q: TrifectaDistribution): number {
  let sum = 0;
  for (const k of Object.keys(p)) {
    const pv = Math.max(p[k] ?? 0, 1e-12);
    const qv = Math.max(q[k] ?? 0, 1e-12);
    const m = 0.5 * (pv + qv);
    sum += 0.5 * pv * Math.log(pv / m) + 0.5 * qv * Math.log(qv / m);
  }
  return sum;
}

export function top2OverlapCount(a: readonly [string, string], b: readonly [string, string]): number {
  let c = 0;
  if (a[0] === b[0] || a[0] === b[1]) c++;
  if (a[1] === b[0] || a[1] === b[1]) c++;
  return c;
}
