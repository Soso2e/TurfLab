// 3独立パラダイム統合研究エンジン（識別モデル CausalPL × 確率的生成モデル GenMC × 類似レース検索 SimRace-v2）。
// 既存基準（Hydro / HydroEns / CausalPL / SimRace-v1 / HybridEns）をすべて同一母集団・同一条件で比較し、
// 3モデル間一致度分析および生成モデルによる不的中レースの因果的敗因分解を行う。
import { extractB13V2Features, fitB13V3Ex, predictB13V2 } from "../boatrace-b13-v2";
import { ensembleDistributions } from "../boatrace-b13-v4";
import { fitHydro, predictHydro } from "../boatrace-hydro";
import {
  buildCausalFeatureMatrices,
  computeCausalVenueStats,
  fitCausalPl,
  predictCausalPl,
  type CausalPlMode,
} from "./causal-pl";
import { aggregateStrategyMetrics } from "./evaluator";
import {
  evaluateGivenSlitSt,
  fitGenMc,
  predictGenMc,
  SLIT_FEAT_DIM,
  type GenMcFittedModel,
} from "./generative-mc";
import {
  blendDistributions,
  jensenShannonDivergence,
  summarizeDistribution,
  top2OverlapCount,
} from "./hybrid";
import { RacerOnlineProfiler } from "./racer-profile";
import { buildSimRaceIndex, predictSimRace } from "./similar-race";
import {
  buildSimRaceV2Index,
  DEFAULT_SIMV2_BASE_WEIGHTS,
  DEFAULT_SIMV2_RICH_WEIGHTS,
  learnSimRaceMetricWeights,
  predictSimRaceV2,
  type SimRaceMetricWeights,
} from "./sim-race-v2";
import type {
  RacerOnlineSnapshot,
  RichBoatRace,
  StrategyMetrics,
  TrifectaDistribution,
} from "./types";

function arrayToDist(arr: readonly { combination: string; probability: number }[]): TrifectaDistribution {
  const out: TrifectaDistribution = {};
  for (const item of arr) out[item.combination] = item.probability;
  return out;
}

export interface FailureDecomposition {
  totalEvaluated: number;
  hitCount: number;
  missCount: number;
  /** 1着ハズレのうち、事後本番STをGenMCに与えると1着確率が大きく跳ね上がる（= 本番STの想定外ゆらぎが主因） */
  miss1stStShock: number;
  /** 1着ハズレのうち、本番STを与えても予測困難（= 1マーク展開・回り足・気象などST以外の要因） */
  miss1stTacticOrAbility: number;
  /** 1着的中・2着ハズレ */
  miss2ndAfter1stHit: number;
  /** 1-2着的中・3着ハズレ */
  miss3rdAfter12Hit: number;
  /** 事前予測3連単LL vs 事後本番ST条件付き3連単LL（STゆらぎによる情報損失量） */
  priorMeanLl: number;
  postStMeanLl: number;
  stInfoGapNats: number;
}

export interface TriParadigmReport {
  mode: CausalPlMode;
  evalFrom: string;
  evalTo: string;
  evaluatedRaces: number;
  learnedMetricWeights: SimRaceMetricWeights;
  overall: StrategyMetrics[];
  splits: { label: string; from: string; to: string; metrics: StrategyMetrics[] }[];
  failureDecomposition: Record<string, FailureDecomposition>;
}

interface InternalEvalRec {
  raceId: string;
  date: string;
  outcomeKey: string;
  order: [number, number, number];
  payout: number;
  purchased: boolean;
  picks: [string, string];
  dist: TrifectaDistribution;
}

interface FailureItem {
  date: string;
  hit: boolean;
  hit1st: boolean;
  hit2nd: boolean;
  priorLl: number;
  postStLl: number;
  stShockDominant: boolean;
}

function summarizeFailures(items: readonly FailureItem[]): FailureDecomposition {
  let hitCount = 0;
  let miss1stStShock = 0;
  let miss1stTacticOrAbility = 0;
  let miss2ndAfter1stHit = 0;
  let miss3rdAfter12Hit = 0;
  let priorSum = 0;
  let postSum = 0;

  for (const it of items) {
    priorSum += it.priorLl;
    postSum += it.postStLl;
    if (it.hit) {
      hitCount++;
    } else if (!it.hit1st) {
      if (it.stShockDominant) miss1stStShock++;
      else miss1stTacticOrAbility++;
    } else if (!it.hit2nd) {
      miss2ndAfter1stHit++;
    } else {
      miss3rdAfter12Hit++;
    }
  }
  const n = Math.max(1, items.length);
  return {
    totalEvaluated: items.length,
    hitCount,
    missCount: items.length - hitCount,
    miss1stStShock,
    miss1stTacticOrAbility,
    miss2ndAfter1stHit,
    miss3rdAfter12Hit,
    priorMeanLl: priorSum / n,
    postStMeanLl: postSum / n,
    stInfoGapNats: (priorSum - postSum) / n,
  };
}

function postStOutcomeEval(
  genModel: GenMcFittedModel,
  race: RichBoatRace,
  online: readonly RacerOnlineSnapshot[],
): { postLl: number; postP1Winner: number } | null {
  const out = race.outcome;
  const ex = race.exhibition;
  if (!out || !ex || out.actualSts.some((v) => v === null || !Number.isFinite(v))) return null;

  const built = buildCausalFeatureMatrices(race, online, genModel.venueStats, genModel.mode);
  const d1Base = genModel.w1.length - SLIT_FEAT_DIM;
  const baseSc1 = built.m1.map((row) => {
    let s = 0;
    for (let k = 0; k < d1Base; k++) s += row[k] * genModel.w1[k];
    return s;
  });
  const baseSc2Off = built.m2.map((row) => row.reduce((s, v, k) => s + v * genModel.w2[k], 0));
  const baseSc3Off = built.m3.map((row) => row.reduce((s, v, k) => s + v * genModel.w3[k], 0));

  const cToI = new Array<number>(7).fill(-1);
  for (let i = 0; i < 6; i++) cToI[built.courses[i]] = i;
  const stByCourse = Array.from({ length: 6 }, (_, c) => {
    const bi = cToI[c + 1];
    return bi >= 0 && out.actualSts[bi] !== null ? out.actualSts[bi]! : 0.16;
  });

  const { probs, p1 } = evaluateGivenSlitSt(genModel, baseSc1, baseSc2Off, baseSc3Off, built.courses, stByCourse);
  const [b1, b2, b3] = out.order;
  let idx = 0;
  let pOut = 1e-12;
  for (let i = 1; i <= 6; i++) {
    for (let j = 1; j <= 6; j++) {
      if (j === i) continue;
      for (let k = 1; k <= 6; k++) {
        if (k === i || k === j) continue;
        if (i === b1 && j === b2 && k === b3) pOut = Math.max(probs[idx], 1e-12);
        idx++;
      }
    }
  }
  return { postLl: -Math.log(pOut), postP1Winner: p1[b1 - 1] };
}

export function runTriParadigmBenchmark(
  allRaces: readonly RichBoatRace[],
  options: {
    mode: CausalPlMode;
    warmupDays?: number;
    metricLearnUntil?: string; // 類似度学習に使う上限日（必ずDiscovery内に限定しHoldoutを触らない）
    splits?: readonly { label: string; from: string; to: string }[];
  },
): TriParadigmReport {
  const mode = options.mode;
  const warmupDays = options.warmupDays ?? 7;
  const metricLearnUntil = options.metricLearnUntil ?? "2026-11-12";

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
  const trainRaces: { race: RichBoatRace; online: RacerOnlineSnapshot[] }[] = [];

  for (const d of days.slice(0, warmupDays)) {
    const dayRaces = byDay.get(d) ?? [];
    for (const r of dayRaces) trainRaces.push({ race: r, online: profiler.snapshotForRace(r) });
    for (const r of dayRaces) profiler.ingestCompletedRace(r);
  }

  let learnedWeights: SimRaceMetricWeights = {
    ...(mode === "rich" ? DEFAULT_SIMV2_RICH_WEIGHTS : DEFAULT_SIMV2_BASE_WEIGHTS),
  };
  let metricLearned = false;

  const strategyNames = [
    "Hydro (baseline)",
    "HydroEns (prod baseline)",
    "CausalPL (baseline)",
    "SimRace-v1 (baseline)",
    "HybridEns (baseline)",
    "GenMC (Correlated MC)",
    "SimRace-v2 (Factor+Metric)",
    "TriParadigmEns",
    "TriConsensus 3/3 (2/2)",
    "TriConsensus 3/3 + HighIn",
    "TriDisagree (Overlap 0/2)",
  ] as const;

  const recordsByStrat = new Map<string, InternalEvalRec[]>();
  for (const name of strategyNames) recordsByStrat.set(name, []);
  const failureItems: FailureItem[] = [];

  for (const day of evalDays) {
    const dayRaces = byDay.get(day) ?? [];
    if (dayRaces.length === 0) continue;

    // 1. Metric Learning for SimRace-v2 strictly ONCE when Discovery ends (zero holdout leak)
    if (!metricLearned && day > metricLearnUntil && trainRaces.length >= 600) {
      const vStatsForMetric = computeCausalVenueStats(trainRaces.map((t) => t.race));
      learnedWeights = learnSimRaceMetricWeights(
        trainRaces.map((t) => t.race),
        vStatsForMetric,
        mode,
      );
      metricLearned = true;
    }

    // 2. Fit all models strictly on trainRaces (date < day)
    const causalModel = fitCausalPl(trainRaces, mode, { lr: 0.06, iters: 200, l2: 0.05 });
    const venueStats = causalModel?.venueStats ?? computeCausalVenueStats(trainRaces.map((t) => t.race));
    const genModel = fitGenMc(trainRaces, mode, { lr: 0.06, iters: 200, l2: 0.05 });
    const simV1Index = buildSimRaceIndex(
      trainRaces.map((t) => t.race),
      venueStats,
      mode,
    );
    const simV2Index = buildSimRaceV2Index(
      trainRaces.map((t) => t.race),
      venueStats,
      mode,
      learnedWeights,
    );

    const hydroSamples = trainRaces.map((t) => ({
      race: t.race.baseRecord,
      features: extractB13V2Features(t.race.baseRecord, { preCutoffExhibitionOnly: true }),
      order: t.race.outcome!.order,
    }));
    const v3Model = fitB13V3Ex(hydroSamples.map((s) => ({ features: s.features, order: s.order })));
    const hydroModel = fitHydro(hydroSamples);

    // 3. Predict all races on `day`
    const daySnaps = dayRaces.map((r) => profiler.snapshotForRace(r));
    for (let i = 0; i < dayRaces.length; i++) {
      const race = dayRaces[i];
      const snap = daySnaps[i];
      const out = race.outcome!;
      const outcomeKey = `${out.order[0]}-${out.order[1]}-${out.order[2]}`;

      const feat = extractB13V2Features(race.baseRecord, { preCutoffExhibitionOnly: true });
      const arrHydro = hydroModel ? predictHydro(hydroModel, race.baseRecord, feat).distribution : [];
      const arrV3 = v3Model ? predictB13V2(v3Model, feat).distribution : arrHydro;
      const distHydro = arrayToDist(arrHydro);
      const distHydroEns = arrayToDist(ensembleDistributions(arrV3, arrHydro, 0.5));

      const distCausal = causalModel ? predictCausalPl(causalModel, race, snap) : distHydro;
      const distSim1 = predictSimRace(simV1Index, race);
      const distHybrid = blendDistributions([
        { dist: distCausal, weight: mode === "rich" ? 0.75 : 0.6 },
        { dist: distSim1, weight: 0.15 },
        { dist: distHydro, weight: mode === "rich" ? 0.1 : 0.25 },
      ]);

      const genPred = genModel
        ? predictGenMc(genModel, race, snap, { nPairs: 40, seed: 1000 + i + day.charCodeAt(9) * 31 })
        : null;
      const distGen = genPred ? genPred.distribution : distCausal;
      const distSim2 = predictSimRaceV2(simV2Index, race, { k: 320 });

      const distTri = blendDistributions([
        { dist: distCausal, weight: 0.35 },
        { dist: distGen, weight: 0.35 },
        { dist: distSim2, weight: 0.25 },
        { dist: distHydro, weight: 0.05 },
      ]);

      const sumHydro = summarizeDistribution(distHydro);
      const sumHydroEns = summarizeDistribution(distHydroEns);
      const sumCausal = summarizeDistribution(distCausal);
      const sumSim1 = summarizeDistribution(distSim1);
      const sumHybrid = summarizeDistribution(distHybrid);
      const sumGen = summarizeDistribution(distGen);
      const sumSim2 = summarizeDistribution(distSim2);
      const sumTri = summarizeDistribution(distTri);

      // Tri-paradigm agreement: CausalPL x GenMC x SimRace-v2
      const ovCG = top2OverlapCount(sumCausal.top2HeadFixed, sumGen.top2HeadFixed);
      const ovCS = top2OverlapCount(sumCausal.top2HeadFixed, sumSim2.top2HeadFixed);
      const ovGS = top2OverlapCount(sumGen.top2HeadFixed, sumSim2.top2HeadFixed);
      const all3Agree2 = ovCG === 2 && ovCS === 2 && ovGS === 2;
      const all3Disagree = ovCS === 0 && ovGS === 0;
      const isHighIn = (venueStats.venueB1Rate[race.venue] ?? 0.55) >= 0.58;
      // Compute JSD for diagnostic stability (unused for filtering)
      void jensenShannonDivergence(distGen, distSim2);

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
      push("CausalPL (baseline)", distCausal, sumCausal.top2HeadFixed, true);
      push("SimRace-v1 (baseline)", distSim1, sumSim1.top2HeadFixed, true);
      push("HybridEns (baseline)", distHybrid, sumHybrid.top2HeadFixed, true);
      push("GenMC (Correlated MC)", distGen, sumGen.top2HeadFixed, true);
      push("SimRace-v2 (Factor+Metric)", distSim2, sumSim2.top2HeadFixed, true);
      push("TriParadigmEns", distTri, sumTri.top2HeadFixed, true);
      push("TriConsensus 3/3 (2/2)", distTri, sumTri.top2HeadFixed, all3Agree2);
      push("TriConsensus 3/3 + HighIn", distTri, sumTri.top2HeadFixed, all3Agree2 && isHighIn);
      push("TriDisagree (Overlap 0/2)", distTri, sumTri.top2HeadFixed, all3Disagree);

      // Generative Failure Decomposition (TriParadigmEns)
      if (genModel) {
        const post = postStOutcomeEval(genModel, race, snap);
        if (post) {
          const priorLl = -Math.log(Math.max(distTri[outcomeKey] ?? 1e-12, 1e-12));
          const picks = sumTri.top2HeadFixed;
          const predHead = Number(picks[0].split("-")[0]);
          const pred2nds = new Set([Number(picks[0].split("-")[1]), Number(picks[1].split("-")[1])]);
          const hit = picks[0] === outcomeKey || picks[1] === outcomeKey;
          const hit1st = out.order[0] === predHead;
          const hit2nd = hit1st && pred2nds.has(out.order[1]);
          // If knowing actual ST improves LL by >= 0.40 nats (or winner's 1st prob jumps markedly), ST shock was dominant
          const stShockDominant = priorLl - post.postLl >= 0.4;
          failureItems.push({
            date: race.date,
            hit,
            hit1st,
            hit2nd,
            priorLl,
            postStLl: post.postLl,
            stShockDominant,
          });
        }
      }
    }

    // 4. Ingest completed day races ONLY after predicting the entire day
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

  const failureDecomposition: Record<string, FailureDecomposition> = {
    overall: summarizeFailures(failureItems),
  };
  for (const sp of options.splits ?? []) {
    failureDecomposition[sp.label] = summarizeFailures(
      failureItems.filter((f) => f.date >= sp.from && f.date <= sp.to),
    );
  }

  return {
    mode,
    evalFrom: evalDays[0] ?? "",
    evalTo: evalDays[evalDays.length - 1] ?? "",
    evaluatedRaces: recordsByStrat.get(strategyNames[0])?.length ?? 0,
    learnedMetricWeights: learnedWeights,
    overall,
    splits,
    failureDecomposition,
  };
}

export function formatTriParadigmMarkdown(report: TriParadigmReport): string {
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

  lines.push("### 生成モデルによる不的中レースの構造的敗因分解 (TriParadigmEns)");
  lines.push("");
  lines.push(
    "| 期間 | 評価R | 的中 | 1着ハズレ:ST想定外 | 1着ハズレ:展開/能力 | 1着OK・2着ハズレ | 1-2着OK・3着ハズレ | 事前LL → 事後ST条件LL (ST情報ギャップ) |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [label, fd] of Object.entries(report.failureDecomposition)) {
    const pct = (v: number) => `${((v / Math.max(1, fd.totalEvaluated)) * 100).toFixed(1)}%`;
    lines.push(
      `| **${label}** | ${fd.totalEvaluated} | ${fd.hitCount} (${pct(fd.hitCount)}) | ${fd.miss1stStShock} (${pct(fd.miss1stStShock)}) | ${fd.miss1stTacticOrAbility} (${pct(fd.miss1stTacticOrAbility)}) | ${fd.miss2ndAfter1stHit} (${pct(fd.miss2ndAfter1stHit)}) | ${fd.miss3rdAfter12Hit} (${pct(fd.miss3rdAfter12Hit)}) | ${fd.priorMeanLl.toFixed(4)} → ${fd.postStMeanLl.toFixed(4)} (**-${fd.stInfoGapNats.toFixed(4)}**) |`,
    );
  }
  lines.push("");
  lines.push(`学習済み SimRace-v2 距離重み: \`${JSON.stringify(report.learnedMetricWeights)}\``);
  return lines.join("\n");
}

export interface ConvergenceProtocol {
  protocolVersion: string;
  frozenCutoffDate: string;
  evaluationStartDate: string;
  maxDeadlineDate: string;
  primaryCandidate: string;
  selectionRules: {
    mode: CausalPlMode;
    simRaceV2FixedWeights: SimRaceMetricWeights;
    highInMinVenueB1Rate: number;
  };
  sampleTargets: {
    interimPurchasedRaces: number;
    finalPurchasedRaces: number;
    minPurchasedRacesForFinalJudgment: number;
  };
  decisionCriteria: {
    adopt: {
      minPurchasedRaces: number;
      minRoiCiLow: number;
      minRoiExMax: number;
      minHalfSplitRoi: number;
    };
    reject: {
      finalMinPurchasedRaces: number;
      finalFailIfRoiCiLowBelow: number;
      interimEarlyStopMinPurchasedRaces: number;
      interimEarlyStopMaxRoiCiHigh: number;
      interimEarlyStopMaxRoiExMax: number;
    };
  };
}

export type ConvergenceVerdict =
  | "WAITING_FOR_DATA"
  | "IN_PROGRESS"
  | "INTERIM_500R_CONTINUE"
  | "ADOPT"
  | "REJECT_EARLY_STOP"
  | "REJECT"
  | "INCONCLUSIVE";

export interface ConvergenceEvaluationReport {
  protocolVersion: string;
  evaluationStartDate: string;
  latestEvaluatedDate: string | null;
  warmupCount: number;
  evaluatedRaces: number;
  primaryPurchased: number;
  interimTarget: number;
  finalTarget: number;
  verdict: ConvergenceVerdict;
  verdictReason: string;
  metrics: StrategyMetrics[];
  halfSplits: { firstHalfRoi: number | null; secondHalfRoi: number | null };
}

/**
 * 2026-12-09以降の独立した前向き仮想検証を、固定済みプロトコル（重み・選別条件・判定基準）で評価する。
 * frozenCutoffDate 以前は学習のみに使用し、評価には一切含めない。
 */
export function evaluateConvergenceProtocol(
  allRaces: readonly RichBoatRace[],
  protocol: ConvergenceProtocol,
): ConvergenceEvaluationReport {
  const mode = protocol.selectionRules.mode;
  const valid = allRaces
    .filter((r) => r.outcome !== null && r.exhibition !== null && (mode === "base" || r.hasRichRacelist))
    .sort((a, b) => a.date.localeCompare(b.date) || a.venue.localeCompare(b.venue) || a.number - b.number);

  const profiler = new RacerOnlineProfiler();
  const trainRaces: { race: RichBoatRace; online: RacerOnlineSnapshot[] }[] = [];
  const evalByDay = new Map<string, RichBoatRace[]>();

  for (const r of valid) {
    if (r.date <= protocol.frozenCutoffDate) {
      trainRaces.push({ race: r, online: profiler.snapshotForRace(r) });
      profiler.ingestCompletedRace(r);
    } else if (r.date >= protocol.evaluationStartDate) {
      const arr = evalByDay.get(r.date) ?? [];
      arr.push(r);
      evalByDay.set(r.date, arr);
    }
  }

  const evalDays = Array.from(evalByDay.keys()).sort();
  const initialWarmupCount = trainRaces.length;
  const strategyNames = [
    "TriConsensus 3/3 (2/2)",
    "TriConsensus 3/3 + HighIn",
    "TriParadigmEns",
    "HydroEns (prod baseline)",
  ] as const;

  const recordsByStrat = new Map<string, InternalEvalRec[]>();
  for (const name of strategyNames) recordsByStrat.set(name, []);

  for (const day of evalDays) {
    const dayRaces = evalByDay.get(day) ?? [];
    if (dayRaces.length === 0) continue;

    const causalModel = fitCausalPl(trainRaces, mode, { lr: 0.06, iters: 200, l2: 0.05 });
    const venueStats = causalModel?.venueStats ?? computeCausalVenueStats(trainRaces.map((t) => t.race));
    const genModel = fitGenMc(trainRaces, mode, { lr: 0.06, iters: 200, l2: 0.05 });
    const simV2Index = buildSimRaceV2Index(
      trainRaces.map((t) => t.race),
      venueStats,
      mode,
      protocol.selectionRules.simRaceV2FixedWeights,
    );
    const hydroSamples = trainRaces.map((t) => ({
      race: t.race.baseRecord,
      features: extractB13V2Features(t.race.baseRecord, { preCutoffExhibitionOnly: true }),
      order: t.race.outcome!.order,
    }));
    const v3Model = fitB13V3Ex(hydroSamples.map((s) => ({ features: s.features, order: s.order })));
    const hydroModel = fitHydro(hydroSamples);

    const daySnaps = dayRaces.map((r) => profiler.snapshotForRace(r));
    for (let i = 0; i < dayRaces.length; i++) {
      const race = dayRaces[i];
      const snap = daySnaps[i];
      const out = race.outcome!;
      const outcomeKey = `${out.order[0]}-${out.order[1]}-${out.order[2]}`;
      const feat = extractB13V2Features(race.baseRecord, { preCutoffExhibitionOnly: true });
      const arrHydro = hydroModel ? predictHydro(hydroModel, race.baseRecord, feat).distribution : [];
      const arrV3 = v3Model ? predictB13V2(v3Model, feat).distribution : arrHydro;
      const distHydro = arrayToDist(arrHydro);
      const distHydroEns = arrayToDist(ensembleDistributions(arrV3, arrHydro, 0.5));
      const distCausal = causalModel ? predictCausalPl(causalModel, race, snap) : distHydro;
      const genPred = genModel
        ? predictGenMc(genModel, race, snap, { nPairs: 40, seed: 1000 + i + day.charCodeAt(9) * 31 })
        : null;
      const distGen = genPred ? genPred.distribution : distCausal;
      const distSim2 = predictSimRaceV2(simV2Index, race, { k: 320 });
      const distTri = blendDistributions([
        { dist: distCausal, weight: 0.35 },
        { dist: distGen, weight: 0.35 },
        { dist: distSim2, weight: 0.25 },
        { dist: distHydro, weight: 0.05 },
      ]);

      const sumHydroEns = summarizeDistribution(distHydroEns);
      const sumCausal = summarizeDistribution(distCausal);
      const sumGen = summarizeDistribution(distGen);
      const sumSim2 = summarizeDistribution(distSim2);
      const sumTri = summarizeDistribution(distTri);

      const ovCG = top2OverlapCount(sumCausal.top2HeadFixed, sumGen.top2HeadFixed);
      const ovCS = top2OverlapCount(sumCausal.top2HeadFixed, sumSim2.top2HeadFixed);
      const ovGS = top2OverlapCount(sumGen.top2HeadFixed, sumSim2.top2HeadFixed);
      const all3Agree2 = ovCG === 2 && ovCS === 2 && ovGS === 2;
      const isHighIn = (venueStats.venueB1Rate[race.venue] ?? 0.55) >= protocol.selectionRules.highInMinVenueB1Rate;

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

      push("TriConsensus 3/3 (2/2)", distTri, sumTri.top2HeadFixed, all3Agree2);
      push("TriConsensus 3/3 + HighIn", distTri, sumTri.top2HeadFixed, all3Agree2 && isHighIn);
      push("TriParadigmEns", distTri, sumTri.top2HeadFixed, true);
      push("HydroEns (prod baseline)", distHydroEns, sumHydroEns.top2Simple, true);
    }

    for (let i = 0; i < dayRaces.length; i++) {
      trainRaces.push({ race: dayRaces[i], online: daySnaps[i] });
      profiler.ingestCompletedRace(dayRaces[i]);
    }
  }

  const metrics = strategyNames.map((n) => aggregateStrategyMetrics(n, recordsByStrat.get(n)!));
  const primaryRecords = recordsByStrat.get(protocol.primaryCandidate) ?? recordsByStrat.get("TriConsensus 3/3 (2/2)")!;
  const primaryMetric = metrics.find((m) => m.name === protocol.primaryCandidate) ?? metrics[0];
  const boughtPrimary = primaryRecords.filter((r) => r.purchased);
  const mid = Math.floor(boughtPrimary.length / 2);
  const firstHalfRoi =
    mid > 0 ? aggregateStrategyMetrics("h1", boughtPrimary.slice(0, mid)).roi : null;
  const secondHalfRoi =
    boughtPrimary.length - mid > 0 ? aggregateStrategyMetrics("h2", boughtPrimary.slice(mid)).roi : null;

  const latestEvaluatedDate = evalDays.length > 0 ? evalDays[evalDays.length - 1] : null;
  const pCount = primaryMetric.purchased;
  const interimTarget = protocol.sampleTargets.interimPurchasedRaces;
  const finalTarget = protocol.sampleTargets.finalPurchasedRaces;
  const adopt = protocol.decisionCriteria.adopt;
  const reject = protocol.decisionCriteria.reject;

  let verdict: ConvergenceVerdict = "IN_PROGRESS";
  let verdictReason = `前向き検証進行中 (${pCount}/${finalTarget}R)`;

  if (primaryRecords.length === 0) {
    verdict = "WAITING_FOR_DATA";
    verdictReason = `${protocol.evaluationStartDate} 以降の新規評価データ待機中 (0/${interimTarget}R)`;
  } else if (pCount >= adopt.minPurchasedRaces) {
    const splitOk =
      firstHalfRoi !== null &&
      secondHalfRoi !== null &&
      firstHalfRoi >= adopt.minHalfSplitRoi &&
      secondHalfRoi >= adopt.minHalfSplitRoi;
    if (primaryMetric.roiCiLow >= adopt.minRoiCiLow && primaryMetric.roiExMax >= adopt.minRoiExMax && splitOk) {
      verdict = "ADOPT";
      verdictReason = `採用基準達成 (n=${pCount}R, ROI=${primaryMetric.roi.toFixed(1)}%, 95%CI下限=${primaryMetric.roiCiLow.toFixed(1)}%, 最大除外=${primaryMetric.roiExMax.toFixed(1)}%)`;
    } else {
      verdict = "REJECT";
      verdictReason = `最終サンプル到達も採用基準未達 (n=${pCount}R, ROI=${primaryMetric.roi.toFixed(1)}%, 95%CI=[${primaryMetric.roiCiLow.toFixed(1)}..${primaryMetric.roiCiHigh.toFixed(1)}]) — HydroEns維持・研究終了`;
    }
  } else if (latestEvaluatedDate && latestEvaluatedDate >= protocol.maxDeadlineDate) {
    if (pCount < protocol.sampleTargets.minPurchasedRacesForFinalJudgment) {
      verdict = "INCONCLUSIVE";
      verdictReason = `最大打ち切り期限(${protocol.maxDeadlineDate})到達・必要サンプル未達(n=${pCount}R < ${protocol.sampleTargets.minPurchasedRacesForFinalJudgment}R) — 判定不能(HydroEns維持・研究終了)`;
    } else {
      verdict = "REJECT";
      verdictReason = `最大打ち切り期限(${protocol.maxDeadlineDate})到達・採用基準未達(n=${pCount}R, 95%CI下限=${primaryMetric.roiCiLow.toFixed(1)}%) — 棄却(HydroEns維持・研究終了)`;
    }
  } else if (pCount >= interimTarget) {
    if (
      primaryMetric.roiCiHigh < reject.interimEarlyStopMaxRoiCiHigh &&
      primaryMetric.roiExMax < reject.interimEarlyStopMaxRoiExMax
    ) {
      verdict = "REJECT_EARLY_STOP";
      verdictReason = `中間500R早期棄却基準に該当 (n=${pCount}R, 95%CI上限=${primaryMetric.roiCiHigh.toFixed(1)}% < ${reject.interimEarlyStopMaxRoiCiHigh}%, 最大除外=${primaryMetric.roiExMax.toFixed(1)}%)`;
    } else {
      verdict = "INTERIM_500R_CONTINUE";
      verdictReason = `中間評価地点(${interimTarget}R)通過・継続 (n=${pCount}/${finalTarget}R, ROI=${primaryMetric.roi.toFixed(1)}%, 95%CI=[${primaryMetric.roiCiLow.toFixed(1)}..${primaryMetric.roiCiHigh.toFixed(1)}])`;
    }
  }

  return {
    protocolVersion: protocol.protocolVersion,
    evaluationStartDate: protocol.evaluationStartDate,
    latestEvaluatedDate,
    warmupCount: initialWarmupCount,
    evaluatedRaces: primaryRecords.length,
    primaryPurchased: pCount,
    interimTarget,
    finalTarget,
    verdict,
    verdictReason,
    metrics,
    halfSplits: { firstHalfRoi, secondHalfRoi },
  };
}
