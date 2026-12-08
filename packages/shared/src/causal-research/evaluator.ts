// 厳格な日次 expanding-window 検証エンジン（データリーク排除・日ブロックBootstrap 95%CI・最大払戻除外ROI）。
// 既存の Hydro / HydroEns を同一母集団・同一条件で比較基準として実行する。
import { extractB13V2Features, fitB13V3Ex, predictB13V2 } from "../boatrace-b13-v2";
import { ensembleDistributions } from "../boatrace-b13-v4";
import { fitHydro, predictHydro } from "../boatrace-hydro";
import {
  computeCausalVenueStats,
  fitCausalPl,
  predictCausalPl,
  type CausalPlMode,
} from "./causal-pl";
import { blendDistributions, summarizeDistribution, top2OverlapCount } from "./hybrid";
import { RacerOnlineProfiler } from "./racer-profile";
import { buildSimRaceIndex, predictSimRace } from "./similar-race";
import type { RichBoatRace, StrategyMetrics, TrifectaDistribution } from "./types";

interface EvalRecord {
  raceId: string;
  date: string;
  outcomeKey: string;
  order: [number, number, number];
  payout: number;
  purchased: boolean;
  picks: [string, string];
  dist: TrifectaDistribution;
}

/** 決定論的 PRNG (Mulberry32) で日ブロックBootstrap 95%CI を算出する。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function aggregateStrategyMetrics(
  name: string,
  records: readonly EvalRecord[],
  seed = 42,
): StrategyMetrics {
  const evaluated = records.length;
  const bought = records.filter((r) => r.purchased);
  const purchased = bought.length;
  const purchaseRate = evaluated > 0 ? purchased / evaluated : 0;

  if (purchased === 0) {
    return {
      name,
      evaluated,
      purchased: 0,
      purchaseRate: 0,
      hits: 0,
      hitRate: 0,
      hit1stRate: 0,
      top5Rate: 0,
      logLoss: null,
      ll1st: null,
      ll2nd: null,
      ll3rd: null,
      roi: 0,
      roiCiLow: 0,
      roiCiHigh: 0,
      roiExMax: 0,
      roiExTop5: 0,
      netYen: 0,
      maxDrawdownYen: 0,
    };
  }

  let hits = 0;
  let hit1st = 0;
  let top5 = 0;
  let llSum = 0;
  let ll1Sum = 0;
  let ll2Sum = 0;
  let ll3Sum = 0;
  const payouts: number[] = [];
  const byDay = new Map<string, { cost: number; ret: number }>();

  let bal = 0;
  let peak = 0;
  let maxDd = 0;

  for (const r of bought) {
    const isHit = r.picks[0] === r.outcomeKey || r.picks[1] === r.outcomeKey;
    const ret = isHit ? r.payout : 0;
    if (isHit) hits++;
    payouts.push(ret);
    bal += ret - 200;
    if (bal > peak) peak = bal;
    if (peak - bal > maxDd) maxDd = peak - bal;

    const dStat = byDay.get(r.date) ?? { cost: 0, ret: 0 };
    dStat.cost += 200;
    dStat.ret += ret;
    byDay.set(r.date, dStat);

    const pOut = Math.max(r.dist[r.outcomeKey] ?? 1e-12, 1e-12);
    llSum += -Math.log(pOut);

    const [o1, o2] = r.order;
    let p1 = 0;
    let p12 = 0;
    const p1All = new Float64Array(7);
    const sorted = Object.entries(r.dist).sort((a, b) => b[1] - a[1]);
    for (let i = 0; i < Math.min(5, sorted.length); i++) {
      if (sorted[i][0] === r.outcomeKey) {
        top5++;
        break;
      }
    }
    for (const [k, v] of sorted) {
      const parts = k.split("-");
      const b1 = Number(parts[0]);
      const b2 = Number(parts[1]);
      p1All[b1] += v;
      if (b1 === o1) {
        p1 += v;
        if (b2 === o2) p12 += v;
      }
    }
    let bestB1 = 1;
    for (let b = 2; b <= 6; b++) if (p1All[b] > p1All[bestB1]) bestB1 = b;
    if (bestB1 === o1) hit1st++;

    ll1Sum += -Math.log(Math.max(p1, 1e-12));
    ll2Sum += -Math.log(Math.max(p12 / Math.max(p1, 1e-12), 1e-12));
    ll3Sum += -Math.log(Math.max(pOut / Math.max(p12, 1e-12), 1e-12));
  }

  const cost = purchased * 200;
  const retSum = payouts.reduce((a, b) => a + b, 0);
  const roi = (retSum / cost) * 100;
  const sortedPays = [...payouts].sort((a, b) => b - a);
  const roiExMax = ((retSum - (sortedPays[0] ?? 0)) / cost) * 100;
  const top5Pay = sortedPays.slice(0, 5).reduce((a, b) => a + b, 0);
  const roiExTop5 = ((retSum - top5Pay) / cost) * 100;

  // 日ブロックBootstrap 95%CI (1000回)
  const dayArr = Array.from(byDay.values());
  const rng = mulberry32(seed);
  const boots: number[] = [];
  for (let b = 0; b < 1000; b++) {
    let bc = 0;
    let br = 0;
    for (let i = 0; i < dayArr.length; i++) {
      const pick = dayArr[Math.floor(rng() * dayArr.length)];
      bc += pick.cost;
      br += pick.ret;
    }
    boots.push(bc > 0 ? (br / bc) * 100 : 0);
  }
  boots.sort((a, b) => a - b);

  return {
    name,
    evaluated,
    purchased,
    purchaseRate,
    hits,
    hitRate: (hits / purchased) * 100,
    hit1stRate: (hit1st / purchased) * 100,
    top5Rate: (top5 / purchased) * 100,
    logLoss: llSum / purchased,
    ll1st: ll1Sum / purchased,
    ll2nd: ll2Sum / purchased,
    ll3rd: ll3Sum / purchased,
    roi,
    roiCiLow: boots[25] ?? roi,
    roiCiHigh: boots[974] ?? roi,
    roiExMax,
    roiExTop5,
    netYen: retSum - cost,
    maxDrawdownYen: maxDd,
  };
}

export interface CausalBenchmarkReport {
  mode: CausalPlMode;
  evalFrom: string;
  evalTo: string;
  evaluatedRaces: number;
  overall: StrategyMetrics[];
  splits: { label: string; from: string; to: string; metrics: StrategyMetrics[] }[];
}

function arrayToDistribution(arr: readonly { combination: string; probability: number }[]): TrifectaDistribution {
  const out: TrifectaDistribution = {};
  for (const item of arr) out[item.combination] = item.probability;
  return out;
}

export function runCausalExpandingBenchmark(
  allRaces: readonly RichBoatRace[],
  options: {
    mode: CausalPlMode;
    warmupDays?: number;
    splits?: readonly { label: string; from: string; to: string }[];
  },
): CausalBenchmarkReport {
  const mode = options.mode;
  const warmupDays = options.warmupDays ?? 7;
  const valid = allRaces
    .filter((r) => r.outcome !== null && r.exhibition !== null && (mode === "base" || r.hasRichRacelist))
    .sort((a, b) => a.date.localeCompare(b.date) || a.venue.localeCompare(b.venue) || a.number - b.number);

  const byDay = new Map<string, RichBoatRace[]>();
  for (const r of valid) {
    const arr = byDay.get(r.date) ?? [];
    arr.push(r);
    byDay.set(r.date, arr);
  }
  const days = Array.from(byDay.keys()).sort();
  const evalDays = days.slice(warmupDays);

  const profiler = new RacerOnlineProfiler();
  const trainRaces: { race: RichBoatRace; online: ReturnType<RacerOnlineProfiler["snapshotForRace"]> }[] = [];

  // Warmup ingestion (strictly chronological)
  for (const d of days.slice(0, warmupDays)) {
    const dayRaces = byDay.get(d) ?? [];
    for (const r of dayRaces) {
      trainRaces.push({ race: r, online: profiler.snapshotForRace(r) });
    }
    for (const r of dayRaces) profiler.ingestCompletedRace(r);
  }

  const strategyNames = [
    "Hydro (baseline)",
    "HydroEns (prod baseline)",
    `CausalPL-${mode}`,
    `SimRace-${mode} (kNN)`,
    `HybridEns-${mode}`,
    `Consensus-${mode} (2/2)`,
    `Consensus-${mode}+HighIn`,
  ] as const;
  const recordsByStrat = new Map<string, EvalRecord[]>();
  for (const n of strategyNames) recordsByStrat.set(n, []);

  for (const day of evalDays) {
    const dayRaces = byDay.get(day) ?? [];
    if (dayRaces.length === 0) continue;

    // 1. Fit models strictly on trainRaces (date < day)
    const causalModel = fitCausalPl(trainRaces, mode);
    const venueStats = causalModel?.venueStats ?? computeCausalVenueStats(trainRaces.map((t) => t.race));
    const simIndex = buildSimRaceIndex(
      trainRaces.map((t) => t.race),
      venueStats,
      mode,
    );

    const hydroSamples = trainRaces.map((t) => ({
      race: t.race.baseRecord,
      features: extractB13V2Features(t.race.baseRecord, { preCutoffExhibitionOnly: true }),
      order: t.race.outcome!.order,
    }));
    const v3Model = fitB13V3Ex(hydroSamples.map((s) => ({ features: s.features, order: s.order })));
    const hydroModel = fitHydro(hydroSamples);

    // 2. Predict all races on `day` (using strictly < day online profiler!)
    const daySnaps = dayRaces.map((r) => profiler.snapshotForRace(r));
    for (let i = 0; i < dayRaces.length; i++) {
      const race = dayRaces[i];
      const snap = daySnaps[i];
      const out = race.outcome!;
      const outcomeKey = `${out.order[0]}-${out.order[1]}-${out.order[2]}`;

      const feat = extractB13V2Features(race.baseRecord, { preCutoffExhibitionOnly: true });
      const arrHydro = hydroModel ? predictHydro(hydroModel, race.baseRecord, feat).distribution : [];
      const arrV3 = v3Model ? predictB13V2(v3Model, feat).distribution : arrHydro;
      const arrHydroEns = ensembleDistributions(arrV3, arrHydro, 0.5);

      const distHydro = arrayToDistribution(arrHydro);
      const distHydroEns = arrayToDistribution(arrHydroEns);

      const distCausal = causalModel ? predictCausalPl(causalModel, race, snap) : distHydro;
      const distSim = predictSimRace(simIndex, race);
      const distHybrid = blendDistributions([
        { dist: distCausal, weight: mode === "rich" ? 0.75 : 0.6 },
        { dist: distSim, weight: 0.15 },
        { dist: distHydro, weight: mode === "rich" ? 0.1 : 0.25 },
      ]);

      const sumHydro = summarizeDistribution(distHydro);
      const sumHydroEns = summarizeDistribution(distHydroEns);
      const sumCausal = summarizeDistribution(distCausal);
      const sumSim = summarizeDistribution(distSim);
      const sumHybrid = summarizeDistribution(distHybrid);

      const overlap = top2OverlapCount(sumCausal.top2HeadFixed, sumSim.top2HeadFixed);
      const isHighIn = (venueStats.venueB1Rate[race.venue] ?? 0.55) >= 0.58;

      const push = (name: string, dist: TrifectaDistribution, picks: [string, string], purchased: boolean) => {
        recordsByStrat.get(name)!.push({
          raceId: race.id,
          date: race.date,
          outcomeKey,
          order: out.order,
          payout: out.payout,
          purchased,
          picks,
          dist,
        });
      };

      push("Hydro (baseline)", distHydro, sumHydro.top2HeadFixed, true);
      push("HydroEns (prod baseline)", distHydroEns, sumHydroEns.top2Simple, true);
      push(`CausalPL-${mode}`, distCausal, sumCausal.top2HeadFixed, true);
      push(`SimRace-${mode} (kNN)`, distSim, sumSim.top2HeadFixed, true);
      push(`HybridEns-${mode}`, distHybrid, sumHybrid.top2HeadFixed, true);
      push(`Consensus-${mode} (2/2)`, distHybrid, sumHybrid.top2HeadFixed, overlap === 2);
      push(`Consensus-${mode}+HighIn`, distHybrid, sumHybrid.top2HeadFixed, overlap === 2 && isHighIn);
    }

    // 3. Ingest completed day races ONLY after predicting the entire day
    for (let i = 0; i < dayRaces.length; i++) {
      trainRaces.push({ race: dayRaces[i], online: daySnaps[i] });
      profiler.ingestCompletedRace(dayRaces[i]);
    }
  }

  const overall = strategyNames.map((n) => aggregateStrategyMetrics(n, recordsByStrat.get(n)!));
  const splits = (options.splits ?? []).map((sp) => ({
    label: sp.label,
    from: sp.from,
    to: sp.to,
    metrics: strategyNames.map((n) =>
      aggregateStrategyMetrics(
        n,
        recordsByStrat.get(n)!.filter((r) => r.date >= sp.from && r.date <= sp.to),
      ),
    ),
  }));

  return {
    mode,
    evalFrom: evalDays[0] ?? "",
    evalTo: evalDays[evalDays.length - 1] ?? "",
    evaluatedRaces: recordsByStrat.get(strategyNames[0])?.length ?? 0,
    overall,
    splits,
  };
}

export function formatCausalBenchmarkMarkdown(report: CausalBenchmarkReport): string {
  const lines: string[] = [];
  const fmtTable = (title: string, list: readonly StrategyMetrics[]) => {
    lines.push(`### ${title}`);
    lines.push("");
    lines.push(
      "| モデル / 戦略 | 購入/評価 (率) | 2点的中率 | 1着率 | Top5率 | 3連単LL (1着/2着/3着) | ROI [95%CI] | 最大除外ROI | 収支 | 最大DD |",
    );
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const m of list) {
      const llStr =
        m.logLoss !== null
          ? `${m.logLoss.toFixed(4)} (${m.ll1st!.toFixed(3)}/${m.ll2nd!.toFixed(3)}/${m.ll3rd!.toFixed(3)})`
          : "—";
      lines.push(
        `| **${m.name}** | ${m.purchased}/${m.evaluated} (${(m.purchaseRate * 100).toFixed(1)}%) | ${m.hitRate.toFixed(2)}% | ${m.hit1stRate.toFixed(1)}% | ${m.top5Rate.toFixed(1)}% | ${llStr} | **${m.roi.toFixed(1)}%** [${m.roiCiLow.toFixed(1)}..${m.roiCiHigh.toFixed(1)}] | ${m.roiExMax.toFixed(1)}% | ${m.netYen >= 0 ? "+" : ""}${m.netYen.toLocaleString()}円 | ${m.maxDrawdownYen.toLocaleString()}円 |`,
      );
    }
    lines.push("");
  };

  fmtTable(`全体 (${report.evalFrom} 〜 ${report.evalTo}, mode=${report.mode}, n=${report.evaluatedRaces})`, report.overall);
  for (const sp of report.splits) {
    fmtTable(`${sp.label} (${sp.from} 〜 ${sp.to})`, sp.metrics);
  }
  return lines.join("\n");
}
