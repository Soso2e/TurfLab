/**
 * モデル間の補完性・適性判定の重複・予想一致時の精度・全モデル見送り時の特徴を
 * 全過去 out-of-sample 判定レコードから定量分析するモジュール（研究専用）。
 */
import type { BoatRecord, BoatResult } from "../boatrace";
import { topThree } from "../boatrace-b13";
import { resultAt, type ResultHistory } from "../boatrace-strategy-research";
import { wilsonInterval } from "./discovery";
import {
  APTITUDE_VERSION,
  type AptitudePolicy,
  type AptitudeResearchRecord,
  type ModelAptitudeProfile,
  type ModelObservation,
} from "./types";

export interface ModelPairSynergyRow {
  modelA: string;
  modelB: string;
  sharedRaces: number;
  bothBuy: number;
  onlyA: number;
  onlyB: number;
  neitherBuy: number;
  /** 適性採用の Jaccard 重複率 = bothBuy / (bothBuy + onlyA + onlyB) */
  jaccard: number | null;
  /** A採用時にBも採用する条件付き確率 */
  conditionalBGivenA: number | null;
  /** 適性スコアのピアソン相関係数 */
  scoreCorrelation: number | null;
  /** A見送り・B採用レースでのBの実績（BがAを補完する力） */
  onlyBSettled: number;
  onlyBHitRate: number | null;
  onlyBRoi: number | null;
  onlyBNet: number;
  /** B見送り・A採用レースでのAの実績（AがBを補完する力） */
  onlyASettled: number;
  onlyAHitRate: number | null;
  onlyARoi: number | null;
  onlyANet: number;
  /** Aが外れまたは見送りだったレースでBが適性採用して的中した件数 */
  aMissBHitCount: number;
  /** Bが外れまたは見送りだったレースでAが適性採用して的中した件数 */
  bMissAHitCount: number;
  /** AまたはBのいずれかが適性採用して的中したレース率（両者カバー対象母集団） */
  unionHitRate: number | null;
  /** 日次純損益のピアソン相関係数（低相関ほどポートフォリオ分散効果が高い） */
  dailyNetCorrelation: number | null;
}

export interface ModelUniqueContributionRow {
  modelId: string;
  adoptedRaces: number;
  /** 他モデルすべてが見送りの中、このモデル単独で採用したレース数 */
  soloAdoptedRaces: number;
  soloSettled: number;
  soloHitRate: number | null;
  soloRoi: number | null;
  soloNet: number;
  /** 適性採用モデル数が1〜2の少数派レースでの採用実績 */
  rareAdoptedRaces: number;
  rareSettled: number;
  rareHitRate: number | null;
  rareRoi: number | null;
  rareNet: number;
}

export interface SuitableCountBucket {
  suitableModelCount: number;
  raceCount: number;
  raceShare: number;
  /** 採用モデル群の平均的中率・ROI（0モデル時は null） */
  adoptedAvgHitRate: number | null;
  adoptedAvgRoi: number | null;
  adoptedAvgTrimmedRoi: number | null;
  /** そのレース群で全モデルを均等に買った場合の反実仮想ROI・的中率 */
  allModelsHitRate: number | null;
  allModelsRoi: number | null;
  allModelsTrimmedRoi: number | null;
  /** レース構造特徴 */
  boat1WinRate: number | null;
  in123Rate: number | null;
  meanWinningPayout: number | null;
  upset10kRate: number | null;
}

export interface TicketAgreementBucket {
  label: string;
  minModels: number;
  maxModels: number | null;
  /** 適性採用モデル群内での一致買い目成績（1点100円換算） */
  aptitudeTicketCount: number;
  aptitudeHits: number;
  aptitudeHitRate: number | null;
  aptitudeHitRate95: [number, number] | null;
  aptitudeRoi: number | null;
  aptitudeTrimmedRoi: number | null;
  aptitudeAvgWinningPayout: number | null;
  /** 対照: 適性フィルタなし全モデルでの同一一致度買い目成績 */
  allModelsTicketCount: number;
  allModelsHits: number;
  allModelsHitRate: number | null;
  allModelsRoi: number | null;
  allModelsTrimmedRoi: number | null;
}

export interface Top1AgreementBucket {
  label: string;
  raceCount: number;
  raceShare: number;
  /** 適性採用モデル群（2モデル以上採用レース）の平均的中率・ROI */
  avgHitRate: number | null;
  avgRoi: number | null;
  avgTrimmedRoi: number | null;
  /** 多数決1着予想艇が実際に1着になった率 */
  consensusTop1WinRate: number | null;
  /** 多数決1着予想が1号艇だった割合 */
  boat1PredictedShare: number | null;
  /** 対照: 全モデルで同じ一致率帯だった場合の平均ROI */
  allModelsAvgRoi: number | null;
}

export interface AllSkipConditionEnrichment {
  key: string;
  label: string;
  order: 1 | 2;
  totalRaces: number;
  allSkipRaces: number;
  /** この条件のレースが全モデル見送りになる割合 */
  allSkipRate: number;
  /** 全体平均の全見送り率に対する過剰濃縮倍率 */
  enrichmentRatio: number;
  /** この条件の全見送りレースで全モデル均等買いした場合のROI */
  allModelsRoiInAllSkip: number | null;
}

export interface RaceStructureStats {
  races: number;
  normalRaces: number;
  boat1WinRate: number | null;
  in123Rate: number | null;
  meanWinningPayout: number | null;
  medianWinningPayout: number | null;
  upset10kRate: number | null;
  nonNormalRate: number | null;
}

export interface AllModelsCounterfactualStats {
  races: number;
  modelRaceSettled: number;
  hitRate: number | null;
  roi: number | null;
  trimmedRoi: number | null;
  roiDayBootstrap95: [number, number] | null;
  netPerRaceYen: number | null;
}

export interface AllSkipAnalysis {
  allSkipRaces: number;
  anyBuyRaces: number;
  allSkipShare: number;
  allSkipCounterfactual: AllModelsCounterfactualStats;
  anyBuyCounterfactual: AllModelsCounterfactualStats;
  /** anyBuy - allSkip の全モデル平均ROI差（正なら全見送りレースほど難関・低ROI） */
  roiGapAnyMinusAllSkip: number | null;
  roiGapBootstrap95: [number, number] | null;
  /** 全見送りレース群における個別モデル別の最良ROI（誰も勝てないか、抜け道があるか） */
  bestModelInAllSkip: { modelId: string; roi: number | null; hitRate: number | null; settled: number } | null;
  allSkipStructure: RaceStructureStats;
  anyBuyStructure: RaceStructureStats;
  enrichedConditions: AllSkipConditionEnrichment[];
}

export interface CrossModelSynergyReport {
  version: typeof APTITUDE_VERSION;
  policy: AptitudePolicy;
  totalRaces: number;
  totalModels: number;
  modelIds: string[];
  /** 全ペア平均の適性採用 Jaccard 重複率 */
  meanPairwiseJaccard: number | null;
  /** 全ペア平均の日次損益相関 */
  meanDailyNetCorrelation: number | null;
  overlapPairs: ModelPairSynergyRow[];
  suitableCountDistribution: SuitableCountBucket[];
  modelUniqueContributions: ModelUniqueContributionRow[];
  ticketAgreementBuckets: TicketAgreementBucket[];
  top1AgreementBuckets: Top1AgreementBucket[];
  allSkip: AllSkipAnalysis;
}

function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n < 3 || ys.length !== n) return null;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n;
  const my = sy / n;
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 1e-12 ? num / denom : null;
}

function extractRaceRealOutcome(result: BoatResult | undefined): {
  settled: boolean;
  normal: boolean;
  order: string | null;
  firstBoat: number | null;
  winningPayout: number | null;
} {
  if (!result) return { settled: false, normal: false, order: null, firstBoat: null, winningPayout: null };
  if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) {
    return { settled: false, normal: false, order: null, firstBoat: null, winningPayout: null };
  }
  const top3 = topThree({ result } as BoatRecord);
  const order = top3?.join("-") ?? null;
  const normal = result.status === "official" && !result.special && !result.refundBoats.length && order !== null;
  const winningPayout = normal && order ? (result.payouts[order] ?? null) : null;
  return {
    settled: true,
    normal,
    order,
    firstBoat: top3 ? top3[0] : null,
    winningPayout,
  };
}

function summarizeStructure(
  raceIds: readonly string[],
  raceOutcomes: ReadonlyMap<string, ReturnType<typeof extractRaceRealOutcome>>,
): RaceStructureStats {
  let settled = 0;
  let normal = 0;
  let boat1Wins = 0;
  let in123 = 0;
  let upset10k = 0;
  const payouts: number[] = [];

  for (const id of raceIds) {
    const o = raceOutcomes.get(id);
    if (!o || !o.settled) continue;
    settled++;
    if (!o.normal) continue;
    normal++;
    if (o.firstBoat === 1) boat1Wins++;
    if (o.order === "1-2-3") in123++;
    if (o.winningPayout !== null) {
      payouts.push(o.winningPayout);
      if (o.winningPayout >= 10_000) upset10k++;
    }
  }
  payouts.sort((a, b) => a - b);
  const meanPayout = payouts.length ? payouts.reduce((s, v) => s + v, 0) / payouts.length : null;
  const medianPayout = payouts.length
    ? payouts.length % 2 === 1
      ? payouts[(payouts.length - 1) / 2]
      : (payouts[payouts.length / 2 - 1] + payouts[payouts.length / 2]) / 2
    : null;

  return {
    races: raceIds.length,
    normalRaces: normal,
    boat1WinRate: normal ? boat1Wins / normal : null,
    in123Rate: normal ? in123 / normal : null,
    meanWinningPayout: meanPayout,
    medianWinningPayout: medianPayout,
    upset10kRate: payouts.length ? upset10k / payouts.length : null,
    nonNormalRate: settled ? (settled - normal) / settled : null,
  };
}

function summarizeCounterfactual(
  raceIds: readonly string[],
  byRace: ReadonlyMap<string, AptitudeResearchRecord[]>,
  outcomes: ReadonlyMap<string, NonNullable<ModelObservation["outcome"]>>,
): AllModelsCounterfactualStats {
  let settled = 0;
  let normal = 0;
  let hits = 0;
  let payout = 0;
  let refund = 0;
  let maxPayout = 0;
  const byDay = new Map<string, { net: number; stake: number }>();

  for (const raceId of raceIds) {
    const recs = byRace.get(raceId) ?? [];
    for (const r of recs) {
      const o = outcomes.get(`${r.modelId}|${r.raceId}`);
      if (!o) continue;
      settled++;
      if (o.normal) {
        normal++;
        if (o.hit) hits++;
      }
      payout += o.payout;
      refund += o.refund;
      if (o.payout > maxPayout) maxPayout = o.payout;
      const cur = byDay.get(r.date) ?? { net: 0, stake: 0 };
      cur.net += o.net;
      cur.stake += 200;
      byDay.set(r.date, cur);
    }
  }
  const stake = settled * 200;
  const net = payout + refund - stake;

  const days = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v);
  const boot: number[] = [];
  if (days.length >= 2) {
    let seed = 20261206;
    for (let i = 0; i < 1000; i++) {
      let n = 0, st = 0;
      for (let j = 0; j < days.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const d = days[Math.floor((seed / 0x1_0000_0000) * days.length)];
        n += d.net;
        st += d.stake;
      }
      boot.push(st > 0 ? 1 + n / st : 1);
    }
    boot.sort((a, b) => a - b);
  }

  return {
    races: raceIds.length,
    modelRaceSettled: settled,
    hitRate: normal ? hits / normal : null,
    roi: stake > 0 ? (payout + refund) / stake : null,
    trimmedRoi: stake > 0 ? (payout + refund - maxPayout) / stake : null,
    roiDayBootstrap95: boot.length ? [boot[24], boot[974]] : null,
    netPerRaceYen: raceIds.length > 0 ? net / raceIds.length : null,
  };
}

/** 1点100円ベースで単一買い目の払戻・返還を計算する。 */
function singleTicketOutcome(
  ticket: string,
  result: BoatResult | undefined,
): { settled: boolean; normal: boolean; hit: boolean; payout: number; refund: number } {
  if (!result) return { settled: false, normal: false, hit: false, payout: 0, refund: 0 };
  if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) {
    return { settled: false, normal: false, hit: false, payout: 0, refund: 0 };
  }
  if (result.status === "void" || ticket.split("-").some((b) => result.refundBoats.includes(Number(b)))) {
    return { settled: true, normal: false, hit: false, payout: 0, refund: 100 };
  }
  const order = topThree({ result } as BoatRecord)?.join("-") ?? null;
  const normal = result.status === "official" && !result.special && !result.refundBoats.length && order !== null;
  const payout =
    (result.payouts[ticket] ?? 0) + (result.special && !result.special.winning.includes(ticket) ? result.special.per100 : 0);
  const hit = Boolean(normal && order === ticket);
  return { settled: true, normal, hit, payout, refund: 0 };
}

/**
 * 全モデルの out-of-sample 適性判定レコードから、
 * 補完性・適性重複・予想一致精度・全モデル見送り特徴を網羅分析する。
 */
export function analyzeCrossModelSynergy(
  records: readonly AptitudeResearchRecord[],
  outcomes: ReadonlyMap<string, NonNullable<ModelObservation["outcome"]>>,
  results: ResultHistory,
  policy: AptitudePolicy,
  profiles?: Record<string, ModelAptitudeProfile>,
): CrossModelSynergyReport {
  const modelIds = [...new Set(records.map((r) => r.modelId))];
  const byRace = new Map<string, AptitudeResearchRecord[]>();
  const raceDate = new Map<string, string>();
  for (const r of records) {
    const arr = byRace.get(r.raceId) ?? [];
    arr.push(r);
    byRace.set(r.raceId, arr);
    if (!raceDate.has(r.raceId)) raceDate.set(r.raceId, r.date);
  }
  const raceIds = [...byRace.keys()].sort((a, b) => {
    const da = raceDate.get(a) ?? "";
    const db = raceDate.get(b) ?? "";
    return da.localeCompare(db) || a.localeCompare(b);
  });

  // 条件キー→人間可読ラベル辞書をプロファイルから構築
  const conditionLabels = new Map<string, { label: string; order: 1 | 2 }>();
  if (profiles) {
    for (const p of Object.values(profiles)) {
      for (const [k, c] of Object.entries(p.conditions)) {
        if (!conditionLabels.has(k)) conditionLabels.set(k, { label: c.label, order: c.order });
      }
    }
  }

  // レース単位の実結果マップ
  const raceResultMap = new Map<string, BoatResult | undefined>();
  const raceRealOutcomeMap = new Map<string, ReturnType<typeof extractRaceRealOutcome>>();
  for (const id of raceIds) {
    const res = resultAt(results.get(id) ?? []);
    raceResultMap.set(id, res);
    raceRealOutcomeMap.set(id, extractRaceRealOutcome(res));
  }

  // モデル別の日次純損益（採用レースのみ）を事前計算
  const dates = [...new Set(records.map((r) => r.date))].sort();
  const dailyNetByModel = new Map<string, Map<string, number>>();
  for (const m of modelIds) {
    const dm = new Map<string, number>();
    for (const d of dates) dm.set(d, 0);
    dailyNetByModel.set(m, dm);
  }
  for (const r of records) {
    if (!r.policyDecisions[policy].buy) continue;
    const o = outcomes.get(`${r.modelId}|${r.raceId}`);
    if (!o) continue;
    const dm = dailyNetByModel.get(r.modelId)!;
    dm.set(r.date, (dm.get(r.date) ?? 0) + o.net);
  }

  // 1. ペアワイズ重複 & 補完性行列
  const overlapPairs: ModelPairSynergyRow[] = [];
  for (let i = 0; i < modelIds.length; i++) {
    for (let j = i + 1; j < modelIds.length; j++) {
      const mA = modelIds[i];
      const mB = modelIds[j];
      let sharedRaces = 0, bothBuy = 0, onlyA = 0, onlyB = 0, neitherBuy = 0;
      const scoresA: number[] = [];
      const scoresB: number[] = [];

      let onlyBSettled = 0, onlyBNormal = 0, onlyBHits = 0, onlyBPayout = 0, onlyBRefund = 0;
      let onlyASettled = 0, onlyANormal = 0, onlyAHits = 0, onlyAPayout = 0, onlyARefund = 0;
      let aMissBHitCount = 0, bMissAHitCount = 0;
      let unionCoveredNormal = 0, unionHits = 0;

      for (const raceId of raceIds) {
        const recs = byRace.get(raceId)!;
        const rA = recs.find((x) => x.modelId === mA);
        const rB = recs.find((x) => x.modelId === mB);
        if (!rA || !rB) continue;
        sharedRaces++;
        scoresA.push(rA.aptitudeScore);
        scoresB.push(rB.aptitudeScore);

        const buyA = rA.policyDecisions[policy].buy;
        const buyB = rB.policyDecisions[policy].buy;
        const oA = outcomes.get(`${mA}|${raceId}`);
        const oB = outcomes.get(`${mB}|${raceId}`);

        if (buyA && buyB) bothBuy++;
        else if (buyA && !buyB) {
          onlyA++;
          if (oA) {
            onlyASettled++;
            if (oA.normal) { onlyANormal++; if (oA.hit) onlyAHits++; }
            onlyAPayout += oA.payout;
            onlyARefund += oA.refund;
          }
        } else if (!buyA && buyB) {
          onlyB++;
          if (oB) {
            onlyBSettled++;
            if (oB.normal) { onlyBNormal++; if (oB.hit) onlyBHits++; }
            onlyBPayout += oB.payout;
            onlyBRefund += oB.refund;
          }
        } else {
          neitherBuy++;
        }

        const aAdoptedHit = Boolean(buyA && oA?.normal && oA.hit);
        const bAdoptedHit = Boolean(buyB && oB?.normal && oB.hit);
        if (!aAdoptedHit && bAdoptedHit) aMissBHitCount++;
        if (!bAdoptedHit && aAdoptedHit) bMissAHitCount++;

        if ((buyA || buyB) && (oA?.normal || oB?.normal)) {
          unionCoveredNormal++;
          if (aAdoptedHit || bAdoptedHit) unionHits++;
        }
      }

      const unionBuy = bothBuy + onlyA + onlyB;
      const dA = dates.map((d) => dailyNetByModel.get(mA)!.get(d) ?? 0);
      const dB = dates.map((d) => dailyNetByModel.get(mB)!.get(d) ?? 0);

      overlapPairs.push({
        modelA: mA,
        modelB: mB,
        sharedRaces,
        bothBuy,
        onlyA,
        onlyB,
        neitherBuy,
        jaccard: unionBuy > 0 ? bothBuy / unionBuy : null,
        conditionalBGivenA: bothBuy + onlyA > 0 ? bothBuy / (bothBuy + onlyA) : null,
        scoreCorrelation: pearson(scoresA, scoresB),
        onlyBSettled,
        onlyBHitRate: onlyBNormal ? onlyBHits / onlyBNormal : null,
        onlyBRoi: onlyBSettled ? (onlyBPayout + onlyBRefund) / (onlyBSettled * 200) : null,
        onlyBNet: onlyBPayout + onlyBRefund - onlyBSettled * 200,
        onlyASettled,
        onlyAHitRate: onlyANormal ? onlyAHits / onlyANormal : null,
        onlyARoi: onlyASettled ? (onlyAPayout + onlyARefund) / (onlyASettled * 200) : null,
        onlyANet: onlyAPayout + onlyARefund - onlyASettled * 200,
        aMissBHitCount,
        bMissAHitCount,
        unionHitRate: unionCoveredNormal ? unionHits / unionCoveredNormal : null,
        dailyNetCorrelation: pearson(dA, dB),
      });
    }
  }

  const validJaccards = overlapPairs.map((p) => p.jaccard).filter((v): v is number => v !== null);
  const validDayCorrs = overlapPairs.map((p) => p.dailyNetCorrelation).filter((v): v is number => v !== null);

  // 2. 適性モデル数別分布（0..modelIds.length）＆各モデルの単独/少数採用貢献
  const racesBySuitableCount = new Map<number, string[]>();
  const uniqueMap = new Map<
    string,
    {
      adoptedRaces: number;
      soloAdoptedRaces: number; soloSettled: number; soloNormal: number; soloHits: number; soloPayout: number; soloRefund: number;
      rareAdoptedRaces: number; rareSettled: number; rareNormal: number; rareHits: number; rarePayout: number; rareRefund: number;
    }
  >();
  for (const m of modelIds) {
    uniqueMap.set(m, {
      adoptedRaces: 0,
      soloAdoptedRaces: 0, soloSettled: 0, soloNormal: 0, soloHits: 0, soloPayout: 0, soloRefund: 0,
      rareAdoptedRaces: 0, rareSettled: 0, rareNormal: 0, rareHits: 0, rarePayout: 0, rareRefund: 0,
    });
  }

  const allSkipRaceIds: string[] = [];
  const anyBuyRaceIds: string[] = [];

  for (const raceId of raceIds) {
    const recs = byRace.get(raceId)!;
    const buyers = recs.filter((r) => r.policyDecisions[policy].buy);
    const k = buyers.length;
    const arr = racesBySuitableCount.get(k) ?? [];
    arr.push(raceId);
    racesBySuitableCount.set(k, arr);

    if (k === 0) allSkipRaceIds.push(raceId);
    else anyBuyRaceIds.push(raceId);

    for (const r of buyers) {
      const u = uniqueMap.get(r.modelId)!;
      u.adoptedRaces++;
      const o = outcomes.get(`${r.modelId}|${raceId}`);
      if (k === 1) {
        u.soloAdoptedRaces++;
        if (o) {
          u.soloSettled++;
          if (o.normal) { u.soloNormal++; if (o.hit) u.soloHits++; }
          u.soloPayout += o.payout;
          u.soloRefund += o.refund;
        }
      }
      if (k <= 2) {
        u.rareAdoptedRaces++;
        if (o) {
          u.rareSettled++;
          if (o.normal) { u.rareNormal++; if (o.hit) u.rareHits++; }
          u.rarePayout += o.payout;
          u.rareRefund += o.refund;
        }
      }
    }
  }

  const suitableCountDistribution: SuitableCountBucket[] = [];
  for (let k = 0; k <= modelIds.length; k++) {
    const rIds = racesBySuitableCount.get(k) ?? [];
    if (rIds.length === 0 && k > 0) continue;
    let aSettled = 0, aNormal = 0, aHits = 0, aPayout = 0, aRefund = 0, aMaxPayout = 0;
    for (const id of rIds) {
      const recs = byRace.get(id)!;
      for (const r of recs) {
        if (!r.policyDecisions[policy].buy) continue;
        const o = outcomes.get(`${r.modelId}|${id}`);
        if (!o) continue;
        aSettled++;
        if (o.normal) { aNormal++; if (o.hit) aHits++; }
        aPayout += o.payout;
        aRefund += o.refund;
        if (o.payout > aMaxPayout) aMaxPayout = o.payout;
      }
    }
    const cf = summarizeCounterfactual(rIds, byRace, outcomes);
    const st = summarizeStructure(rIds, raceRealOutcomeMap);
    suitableCountDistribution.push({
      suitableModelCount: k,
      raceCount: rIds.length,
      raceShare: raceIds.length ? rIds.length / raceIds.length : 0,
      adoptedAvgHitRate: aNormal ? aHits / aNormal : null,
      adoptedAvgRoi: aSettled ? (aPayout + aRefund) / (aSettled * 200) : null,
      adoptedAvgTrimmedRoi: aSettled ? (aPayout + aRefund - aMaxPayout) / (aSettled * 200) : null,
      allModelsHitRate: cf.hitRate,
      allModelsRoi: cf.roi,
      allModelsTrimmedRoi: cf.trimmedRoi,
      boat1WinRate: st.boat1WinRate,
      in123Rate: st.in123Rate,
      meanWinningPayout: st.meanWinningPayout,
      upset10kRate: st.upset10kRate,
    });
  }

  const modelUniqueContributions: ModelUniqueContributionRow[] = modelIds.map((m) => {
    const u = uniqueMap.get(m)!;
    return {
      modelId: m,
      adoptedRaces: u.adoptedRaces,
      soloAdoptedRaces: u.soloAdoptedRaces,
      soloSettled: u.soloSettled,
      soloHitRate: u.soloNormal ? u.soloHits / u.soloNormal : null,
      soloRoi: u.soloSettled ? (u.soloPayout + u.soloRefund) / (u.soloSettled * 200) : null,
      soloNet: u.soloPayout + u.soloRefund - u.soloSettled * 200,
      rareAdoptedRaces: u.rareAdoptedRaces,
      rareSettled: u.rareSettled,
      rareHitRate: u.rareNormal ? u.rareHits / u.rareNormal : null,
      rareRoi: u.rareSettled ? (u.rarePayout + u.rareRefund) / (u.rareSettled * 200) : null,
      rareNet: u.rarePayout + u.rareRefund - u.rareSettled * 200,
    };
  });

  // 3. 予想一致時の精度分析（買い目一致数別：適性採用モデル vs 全モデル）
  const ticketDefs: { label: string; minModels: number; maxModels: number | null }[] = [
    { label: "1モデル単独", minModels: 1, maxModels: 1 },
    { label: "2モデル一致", minModels: 2, maxModels: 2 },
    { label: "3モデル一致", minModels: 3, maxModels: 3 },
    { label: "4モデル一致", minModels: 4, maxModels: 4 },
    { label: "5モデル以上一致", minModels: 5, maxModels: null },
  ];
  const makeTicketAcc = () => ({ settled: 0, normal: 0, hits: 0, payout: 0, refund: 0, maxPayout: 0, hitPayoutSum: 0 });
  const aptTicketAcc = ticketDefs.map(makeTicketAcc);
  const allTicketAcc = ticketDefs.map(makeTicketAcc);

  const findBucketIdx = (count: number) =>
    ticketDefs.findIndex((d) => count >= d.minModels && (d.maxModels === null || count <= d.maxModels));

  for (const raceId of raceIds) {
    const res = raceResultMap.get(raceId);
    const recs = byRace.get(raceId)!;

    // 適性採用モデルの買い目投票数
    const aptVotes = new Map<string, number>();
    const allVotes = new Map<string, number>();
    for (const r of recs) {
      const uniqueTickets = new Set(r.tickets);
      for (const t of uniqueTickets) {
        allVotes.set(t, (allVotes.get(t) ?? 0) + 1);
        if (r.policyDecisions[policy].buy) {
          aptVotes.set(t, (aptVotes.get(t) ?? 0) + 1);
        }
      }
    }

    for (const [ticket, cnt] of aptVotes.entries()) {
      const idx = findBucketIdx(cnt);
      if (idx < 0) continue;
      const oc = singleTicketOutcome(ticket, res);
      if (!oc.settled) continue;
      const a = aptTicketAcc[idx];
      a.settled++;
      if (oc.normal) {
        a.normal++;
        if (oc.hit) { a.hits++; a.hitPayoutSum += oc.payout; }
      }
      a.payout += oc.payout;
      a.refund += oc.refund;
      if (oc.payout > a.maxPayout) a.maxPayout = oc.payout;
    }

    for (const [ticket, cnt] of allVotes.entries()) {
      const idx = findBucketIdx(cnt);
      if (idx < 0) continue;
      const oc = singleTicketOutcome(ticket, res);
      if (!oc.settled) continue;
      const a = allTicketAcc[idx];
      a.settled++;
      if (oc.normal) {
        a.normal++;
        if (oc.hit) { a.hits++; a.hitPayoutSum += oc.payout; }
      }
      a.payout += oc.payout;
      a.refund += oc.refund;
      if (oc.payout > a.maxPayout) a.maxPayout = oc.payout;
    }
  }

  const ticketAgreementBuckets: TicketAgreementBucket[] = ticketDefs.map((d, i) => {
    const a = aptTicketAcc[i];
    const b = allTicketAcc[i];
    return {
      label: d.label,
      minModels: d.minModels,
      maxModels: d.maxModels,
      aptitudeTicketCount: a.settled,
      aptitudeHits: a.hits,
      aptitudeHitRate: a.normal ? a.hits / a.normal : null,
      aptitudeHitRate95: wilsonInterval(a.hits, a.normal),
      aptitudeRoi: a.settled ? (a.payout + a.refund) / (a.settled * 100) : null,
      aptitudeTrimmedRoi: a.settled ? (a.payout + a.refund - a.maxPayout) / (a.settled * 100) : null,
      aptitudeAvgWinningPayout: a.hits ? a.hitPayoutSum / a.hits : null,
      allModelsTicketCount: b.settled,
      allModelsHits: b.hits,
      allModelsHitRate: b.normal ? b.hits / b.normal : null,
      allModelsRoi: b.settled ? (b.payout + b.refund) / (b.settled * 100) : null,
      allModelsTrimmedRoi: b.settled ? (b.payout + b.refund - b.maxPayout) / (b.settled * 100) : null,
    };
  });

  // 4. 1着予想艇（Top1艇）一致率帯別成績（適性モデル2者以上採用レース）
  const top1Defs = [
    { label: "全一致 (100%)", min: 1.0, max: 1.01 },
    { label: "高一致 (75%〜99%)", min: 0.75, max: 1.0 },
    { label: "中一致 (50%〜74%)", min: 0.5, max: 0.75 },
    { label: "分裂 (50%未満)", min: 0.0, max: 0.5 },
  ];
  const top1Acc = top1Defs.map(() => ({
    races: 0,
    settled: 0, normal: 0, hits: 0, payout: 0, refund: 0, maxPayout: 0,
    top1Normal: 0, top1Wins: 0, boat1Preds: 0,
    allSettled: 0, allPayout: 0, allRefund: 0,
  }));

  let multiSuitableRaces = 0;
  for (const raceId of raceIds) {
    const recs = byRace.get(raceId)!;
    const buyers = recs.filter((r) => r.policyDecisions[policy].buy && r.top1Boat !== null);
    if (buyers.length < 2) continue;
    multiSuitableRaces++;

    const counts = new Map<number, number>();
    for (const r of buyers) counts.set(r.top1Boat!, (counts.get(r.top1Boat!) ?? 0) + 1);
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const [majorityBoat, majorityCount] = sorted[0];
    const ratio = majorityCount / buyers.length;
    const idx = top1Defs.findIndex((d) => ratio >= d.min && ratio < d.max);
    if (idx < 0) continue;

    const acc = top1Acc[idx];
    acc.races++;
    if (majorityBoat === 1) acc.boat1Preds++;
    const real = raceRealOutcomeMap.get(raceId);
    if (real?.normal && real.firstBoat !== null) {
      acc.top1Normal++;
      if (real.firstBoat === majorityBoat) acc.top1Wins++;
    }
    for (const r of buyers) {
      const o = outcomes.get(`${r.modelId}|${raceId}`);
      if (!o) continue;
      acc.settled++;
      if (o.normal) { acc.normal++; if (o.hit) acc.hits++; }
      acc.payout += o.payout;
      acc.refund += o.refund;
      if (o.payout > acc.maxPayout) acc.maxPayout = o.payout;
    }
    for (const r of recs) {
      const o = outcomes.get(`${r.modelId}|${raceId}`);
      if (!o) continue;
      acc.allSettled++;
      acc.allPayout += o.payout;
      acc.allRefund += o.refund;
    }
  }

  const top1AgreementBuckets: Top1AgreementBucket[] = top1Defs.map((d, i) => {
    const a = top1Acc[i];
    return {
      label: d.label,
      raceCount: a.races,
      raceShare: multiSuitableRaces ? a.races / multiSuitableRaces : 0,
      avgHitRate: a.normal ? a.hits / a.normal : null,
      avgRoi: a.settled ? (a.payout + a.refund) / (a.settled * 200) : null,
      avgTrimmedRoi: a.settled ? (a.payout + a.refund - a.maxPayout) / (a.settled * 200) : null,
      consensusTop1WinRate: a.top1Normal ? a.top1Wins / a.top1Normal : null,
      boat1PredictedShare: a.races ? a.boat1Preds / a.races : null,
      allModelsAvgRoi: a.allSettled ? (a.allPayout + a.allRefund) / (a.allSettled * 200) : null,
    };
  });

  // 5. 全モデル見送り時の特徴分析
  const allSkipCounterfactual = summarizeCounterfactual(allSkipRaceIds, byRace, outcomes);
  const anyBuyCounterfactual = summarizeCounterfactual(anyBuyRaceIds, byRace, outcomes);
  const roiGapAnyMinusAllSkip =
    anyBuyCounterfactual.roi !== null && allSkipCounterfactual.roi !== null
      ? anyBuyCounterfactual.roi - allSkipCounterfactual.roi
      : null;

  // 日ブロックペアブートストラップ（anyBuy - allSkip の全モデル平均ROI差）
  const allSkipSet = new Set(allSkipRaceIds);
  const dayGapStats = dates.map((d) => {
    let anyNet = 0, anyStake = 0, skipNet = 0, skipStake = 0;
    for (const raceId of raceIds) {
      if (raceDate.get(raceId) !== d) continue;
      const isSkip = allSkipSet.has(raceId);
      for (const r of byRace.get(raceId)!) {
        const o = outcomes.get(`${r.modelId}|${raceId}`);
        if (!o) continue;
        if (isSkip) { skipNet += o.net; skipStake += 200; }
        else { anyNet += o.net; anyStake += 200; }
      }
    }
    return { anyNet, anyStake, skipNet, skipStake };
  });

  let roiGapBootstrap95: [number, number] | null = null;
  if (dayGapStats.length >= 2 && allSkipRaceIds.length > 0 && anyBuyRaceIds.length > 0) {
    let seed = 20261206;
    const diffs: number[] = [];
    for (let i = 0; i < 1000; i++) {
      let anyNet = 0, anyStake = 0, skipNet = 0, skipStake = 0;
      for (let j = 0; j < dayGapStats.length; j++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const d = dayGapStats[Math.floor((seed / 0x1_0000_0000) * dayGapStats.length)];
        anyNet += d.anyNet; anyStake += d.anyStake;
        skipNet += d.skipNet; skipStake += d.skipStake;
      }
      if (anyStake > 0 && skipStake > 0) {
        diffs.push(1 + anyNet / anyStake - (1 + skipNet / skipStake));
      }
    }
    if (diffs.length >= 200) {
      diffs.sort((a, b) => a - b);
      roiGapBootstrap95 = [diffs[Math.floor(diffs.length * 0.025)], diffs[Math.floor(diffs.length * 0.975)]];
    }
  }

  // 全見送りレース群での個別モデル最良成績
  let bestModelInAllSkip: AllSkipAnalysis["bestModelInAllSkip"] = null;
  if (allSkipRaceIds.length > 0) {
    for (const m of modelIds) {
      let s = 0, norm = 0, h = 0, p = 0, rf = 0;
      for (const id of allSkipRaceIds) {
        const o = outcomes.get(`${m}|${id}`);
        if (!o) continue;
        s++;
        if (o.normal) { norm++; if (o.hit) h++; }
        p += o.payout;
        rf += o.refund;
      }
      const roi = s > 0 ? (p + rf) / (s * 200) : null;
      if (roi !== null && (!bestModelInAllSkip || roi > (bestModelInAllSkip.roi ?? -1))) {
        bestModelInAllSkip = { modelId: m, roi, hitRate: norm ? h / norm : null, settled: s };
      }
    }
  }

  // 全見送りレースに過剰濃縮される締切前条件（ベース条件のみ：モデル依存の pred_top1 / prob_band は除外）
  const condTotals = new Map<string, { total: number; allSkip: number; skipSettled: number; skipPayout: number; skipRefund: number }>();
  for (const raceId of raceIds) {
    const recs = byRace.get(raceId)!;
    const isSkip = allSkipSet.has(raceId);
    // レース共通の条件キー（全モデル共通の1次・2次条件）
    const baseKeys = new Set(
      (recs[0]?.conditionKeys ?? []).filter((k) => !k.startsWith("pred_top1:") && !k.startsWith("prob_band:")),
    );
    for (const k of baseKeys) {
      const cur = condTotals.get(k) ?? { total: 0, allSkip: 0, skipSettled: 0, skipPayout: 0, skipRefund: 0 };
      cur.total++;
      if (isSkip) {
        cur.allSkip++;
        for (const r of recs) {
          const o = outcomes.get(`${r.modelId}|${raceId}`);
          if (!o) continue;
          cur.skipSettled++;
          cur.skipPayout += o.payout;
          cur.skipRefund += o.refund;
        }
      }
      condTotals.set(k, cur);
    }
  }

  const baseAllSkipShare = raceIds.length ? allSkipRaceIds.length / raceIds.length : 0;
  const enrichedConditions: AllSkipConditionEnrichment[] = [];
  if (baseAllSkipShare > 0) {
    for (const [key, stat] of condTotals.entries()) {
      if (stat.total < 20 || stat.allSkip < 5) continue;
      const rate = stat.allSkip / stat.total;
      const ratio = rate / baseAllSkipShare;
      if (ratio < 1.2) continue;
      const meta = conditionLabels.get(key);
      enrichedConditions.push({
        key,
        label: meta?.label ?? key,
        order: meta?.order ?? (key.includes("&") ? 2 : 1),
        totalRaces: stat.total,
        allSkipRaces: stat.allSkip,
        allSkipRate: rate,
        enrichmentRatio: ratio,
        allModelsRoiInAllSkip: stat.skipSettled > 0 ? (stat.skipPayout + stat.skipRefund) / (stat.skipSettled * 200) : null,
      });
    }
    enrichedConditions.sort((a, b) => b.enrichmentRatio - a.enrichmentRatio || b.allSkipRaces - a.allSkipRaces);
  }

  return {
    version: APTITUDE_VERSION,
    policy,
    totalRaces: raceIds.length,
    totalModels: modelIds.length,
    modelIds,
    meanPairwiseJaccard: validJaccards.length ? validJaccards.reduce((s, v) => s + v, 0) / validJaccards.length : null,
    meanDailyNetCorrelation: validDayCorrs.length ? validDayCorrs.reduce((s, v) => s + v, 0) / validDayCorrs.length : null,
    overlapPairs,
    suitableCountDistribution,
    modelUniqueContributions,
    ticketAgreementBuckets,
    top1AgreementBuckets,
    allSkip: {
      allSkipRaces: allSkipRaceIds.length,
      anyBuyRaces: anyBuyRaceIds.length,
      allSkipShare: baseAllSkipShare,
      allSkipCounterfactual,
      anyBuyCounterfactual,
      roiGapAnyMinusAllSkip,
      roiGapBootstrap95,
      bestModelInAllSkip,
      allSkipStructure: summarizeStructure(allSkipRaceIds, raceRealOutcomeMap),
      anyBuyStructure: summarizeStructure(anyBuyRaceIds, raceRealOutcomeMap),
      enrichedConditions: enrichedConditions.slice(0, 15),
    },
  };
}
