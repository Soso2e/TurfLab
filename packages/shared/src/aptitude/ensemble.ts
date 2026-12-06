/**
 * レースごとに適性のあるモデルを組み合わせる独立仮想戦略モジュール（研究専用）。
 * 既存モデル・対照群（156戦略）・本番運用には一切影響せず、同一の10万円資金制約・1R200円で比較する。
 */
import type { BoatRecord, BoatResult } from "../boatrace";
import { topThree } from "../boatrace-b13";
import { simulateBoatBankroll, type BankrollBet } from "../boatrace-bankroll";
import { resultAt, type ResultHistory } from "../boatrace-strategy-research";
import { wilsonInterval } from "./discovery";
import {
  APTITUDE_VERSION,
  type AptitudePolicy,
  type AptitudeResearchRecord,
  type GroupPerformanceSummary,
} from "./types";

type BankrollSummary = Omit<ReturnType<typeof simulateBoatBankroll>, "ledger">;

export const ENSEMBLE_METHODS = [
  "best-score",
  "best-expected",
  "weighted-vote",
  "prob-pool",
  "consensus-2plus",
  "consensus-3plus",
  "min2-weighted-vote",
] as const;

export type EnsembleMethod = (typeof ENSEMBLE_METHODS)[number] | "all-models-vote";

export const ENSEMBLE_POLICIES: readonly AptitudePolicy[] = ["positive", "top30", "avoid-weak"];

export interface EnsembleStrategySpec {
  id: string;
  method: EnsembleMethod;
  policy: AptitudePolicy | "none";
  label: string;
}

export interface EnsembleRaceDecision {
  strategyId: string;
  raceId: string;
  date: string;
  cutoff: string;
  at: string;
  buy: boolean;
  tickets: string[];
  participatingModels: string[];
  reason: string;
}

export interface EnsembleStrategyReport {
  spec: EnsembleStrategySpec;
  candidates: number;
  purchased: number;
  buyRate: number | null;
  avgParticipatingModels: number | null;
  bankroll: BankrollSummary;
  adopted: GroupPerformanceSummary;
  /** 見送りレースで無条件アンサンブル(all-models-vote)を買っていた場合の反実仮想成績 */
  skippedCounterfactual: GroupPerformanceSummary;
  roiLiftVsSkipped: number | null;
  roiLiftBootstrap95: [number, number] | null;
  /** 無条件全モデル投票(all-models-vote)の全レースROIに対する差分 */
  roiDiffVsAllModelsVote: number | null;
}

export interface EnsembleEvaluationResult {
  version: typeof APTITUDE_VERSION;
  totalRaces: number;
  strategies: EnsembleStrategyReport[];
}

const METHOD_LABELS: Record<EnsembleMethod, string> = {
  "best-score": "最高適性スコア1モデル選択",
  "best-expected": "最高期待キャップROI 1モデル選択",
  "weighted-vote": "適性重み付き投票(上位2点)",
  "prob-pool": "適性重み付き確率プール(上位2点)",
  "consensus-2plus": "適性モデル2者以上一致買い目",
  "consensus-3plus": "適性モデル3者以上一致買い目",
  "min2-weighted-vote": "適性2モデル以上限定・重み付き投票",
  "all-models-vote": "対照: 適性なし全モデル均等投票(上位2点)",
};

export function buildEnsembleSpecs(): EnsembleStrategySpec[] {
  const specs: EnsembleStrategySpec[] = [
    {
      id: "combo/all-models-vote/none",
      method: "all-models-vote",
      policy: "none",
      label: METHOD_LABELS["all-models-vote"],
    },
  ];
  for (const policy of ENSEMBLE_POLICIES) {
    for (const method of ENSEMBLE_METHODS) {
      specs.push({
        id: `combo/${method}/${policy}`,
        method,
        policy,
        label: `${METHOD_LABELS[method]} [${policy}]`,
      });
    }
  }
  return specs;
}

/** 適性スコア・期待キャップROIから非負のモデル重みを算出する（締切前情報のみ）。 */
function modelWeight(r: AptitudeResearchRecord): number {
  const base = Math.max(0.05, r.expectedCappedRoi - 0.45);
  const bonus = 1 + Math.max(-0.5, Math.min(2.0, r.aptitudeScore * 6));
  return Math.max(0.01, base * bonus);
}

/**
 * 1レースの全モデル適性判定レコードから、指定された組み合わせ方式の購入判断（買い目・理由）を決定する。
 * 完全に決定的かつ結果情報を使用しない。
 */
export function decideEnsembleForRace(
  spec: EnsembleStrategySpec,
  raceRecords: readonly AptitudeResearchRecord[],
): EnsembleRaceDecision {
  const first = raceRecords[0];
  const base = {
    strategyId: spec.id,
    raceId: first.raceId,
    date: first.date,
    cutoff: first.cutoff,
    at: first.at,
  };

  // 対照: 適性フィルタなし・全モデル均等投票
  if (spec.method === "all-models-vote" || spec.policy === "none") {
    const voters = raceRecords.filter((r) => r.tickets.length > 0);
    if (!voters.length) {
      return { ...base, buy: false, tickets: [], participatingModels: [], reason: "no-tickets" };
    }
    const scores = new Map<string, { score: number; count: number }>();
    for (const r of voters) {
      r.tickets.forEach((t, idx) => {
        const cur = scores.get(t) ?? { score: 0, count: 0 };
        cur.score += idx === 0 ? 1.0 : 0.75;
        cur.count += 1;
        scores.set(t, cur);
      });
    }
    const top2 = [...scores.entries()]
      .sort((a, b) => b[1].score - a[1].score || b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .slice(0, 2)
      .map(([t]) => t);
    return {
      ...base,
      buy: top2.length > 0,
      tickets: top2,
      participatingModels: voters.map((r) => r.modelId),
      reason: `all-models-vote(${voters.length}models)`,
    };
  }

  const policy = spec.policy;
  const buyers = raceRecords.filter((r) => r.policyDecisions[policy].buy && r.tickets.length > 0);
  if (!buyers.length) {
    return { ...base, buy: false, tickets: [], participatingModels: [], reason: "all-models-skipped" };
  }

  if (spec.method === "best-score") {
    const best = [...buyers].sort(
      (a, b) => b.aptitudeScore - a.aptitudeScore || b.expectedCappedRoi - a.expectedCappedRoi || a.modelId.localeCompare(b.modelId),
    )[0];
    return {
      ...base,
      buy: true,
      tickets: [...best.tickets],
      participatingModels: [best.modelId],
      reason: `best-score:${best.modelId}(score=${(best.aptitudeScore * 100).toFixed(1)}pt)`,
    };
  }

  if (spec.method === "best-expected") {
    const best = [...buyers].sort(
      (a, b) => b.expectedCappedRoi - a.expectedCappedRoi || b.aptitudeScore - a.aptitudeScore || a.modelId.localeCompare(b.modelId),
    )[0];
    return {
      ...base,
      buy: true,
      tickets: [...best.tickets],
      participatingModels: [best.modelId],
      reason: `best-expected:${best.modelId}(exp=${(best.expectedCappedRoi * 100).toFixed(1)}%)`,
    };
  }

  if (spec.method === "min2-weighted-vote" && buyers.length < 2) {
    return { ...base, buy: false, tickets: [], participatingModels: buyers.map((r) => r.modelId), reason: "insufficient-suitable-models(<2)" };
  }

  if (spec.method === "weighted-vote" || spec.method === "min2-weighted-vote") {
    const scores = new Map<string, { score: number; count: number }>();
    for (const r of buyers) {
      const w = modelWeight(r);
      r.tickets.forEach((t, idx) => {
        const rankFactor = idx === 0 ? 1.0 : 0.8;
        const cur = scores.get(t) ?? { score: 0, count: 0 };
        cur.score += w * rankFactor;
        cur.count += 1;
        scores.set(t, cur);
      });
    }
    const top2 = [...scores.entries()]
      .sort((a, b) => b[1].score - a[1].score || b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .slice(0, 2)
      .map(([t]) => t);
    return {
      ...base,
      buy: top2.length > 0,
      tickets: top2,
      participatingModels: buyers.map((r) => r.modelId),
      reason: `${spec.method}(${buyers.length}models)`,
    };
  }

  if (spec.method === "prob-pool") {
    const probBuyers = buyers.filter((r) => r.top5 && r.top5.length > 0);
    if (!probBuyers.length) {
      return { ...base, buy: false, tickets: [], participatingModels: [], reason: "no-probabilistic-suitable-models" };
    }
    const pooled = new Map<string, number>();
    let wSum = 0;
    for (const r of probBuyers) {
      const w = modelWeight(r);
      wSum += w;
      for (const item of r.top5!) {
        pooled.set(item.combination, (pooled.get(item.combination) ?? 0) + w * item.probability);
      }
    }
    const top2 = [...pooled.entries()]
      .map(([comb, v]) => [comb, wSum > 0 ? v / wSum : 0] as const)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 2)
      .map(([t]) => t);
    return {
      ...base,
      buy: top2.length > 0,
      tickets: top2,
      participatingModels: probBuyers.map((r) => r.modelId),
      reason: `prob-pool(${probBuyers.length}models)`,
    };
  }

  // consensus-2plus / consensus-3plus
  const minAgree = spec.method === "consensus-3plus" ? 3 : 2;
  if (buyers.length < minAgree) {
    return {
      ...base,
      buy: false,
      tickets: [],
      participatingModels: buyers.map((r) => r.modelId),
      reason: `insufficient-suitable-models(<${minAgree})`,
    };
  }
  const ticketVotes = new Map<string, { count: number; weight: number; models: string[] }>();
  for (const r of buyers) {
    const w = modelWeight(r);
    for (const t of new Set(r.tickets)) {
      const cur = ticketVotes.get(t) ?? { count: 0, weight: 0, models: [] };
      cur.count += 1;
      cur.weight += w;
      cur.models.push(r.modelId);
      ticketVotes.set(t, cur);
    }
  }
  const agreed = [...ticketVotes.entries()]
    .filter(([, v]) => v.count >= minAgree)
    .sort((a, b) => b[1].count - a[1].count || b[1].weight - a[1].weight || a[0].localeCompare(b[0]))
    .slice(0, 2);

  if (!agreed.length) {
    return {
      ...base,
      buy: false,
      tickets: [],
      participatingModels: buyers.map((r) => r.modelId),
      reason: `no-consensus-ticket(>=${minAgree})`,
    };
  }
  const participating = [...new Set(agreed.flatMap(([, v]) => v.models))];
  return {
    ...base,
    buy: true,
    tickets: agreed.map(([t]) => t),
    participatingModels: participating,
    reason: `consensus>=${minAgree}(${agreed.map(([t, v]) => `${t}:${v.count}m`).join(",")})`,
  };
}

interface TicketSetOutcome {
  payout: number;
  refund: number;
  net: number;
  hit: boolean;
  normal: boolean;
}

function scoreTickets(tickets: readonly string[], at: string, result: BoatResult | undefined): TicketSetOutcome | null {
  if (!result || !(Date.parse(result.evidence.fetchedAt) > Date.parse(at))) return null;
  if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) return null;
  if (!tickets.length) return null;

  const unit = 200 / tickets.length;
  let payout = 0;
  let refund = 0;
  for (const t of tickets) {
    if (result.status === "void" || t.split("-").some((b) => result.refundBoats.includes(Number(b)))) {
      refund += unit;
    } else {
      const base = (result.payouts[t] ?? 0) + (result.special && !result.special.winning.includes(t) ? result.special.per100 : 0);
      payout += (base * unit) / 100;
    }
  }
  const order = topThree({ result } as BoatRecord)?.join("-") ?? null;
  const normal = result.status === "official" && !result.special && !result.refundBoats.length && order !== null;
  const hit = Boolean(normal && order && tickets.includes(order));
  return { payout, refund, net: payout + refund - 200, hit, normal };
}

function summarizeDecisionGroup(
  items: readonly { date: string; outcome: TicketSetOutcome | null }[],
): GroupPerformanceSummary {
  const settled = items.filter((x): x is { date: string; outcome: TicketSetOutcome } => x.outcome !== null);
  const normal = settled.filter((x) => x.outcome.normal);
  const hits = normal.filter((x) => x.outcome.hit).length;
  const stake = settled.length * 200;
  const payout = settled.reduce((s, x) => s + x.outcome.payout, 0);
  const refund = settled.reduce((s, x) => s + x.outcome.refund, 0);
  const net = payout + refund - stake;
  const maxPayout = settled.reduce((m, x) => Math.max(m, x.outcome.payout), 0);

  const byDay = new Map<string, { net: number; stake: number }>();
  for (const x of settled) {
    const cur = byDay.get(x.date) ?? { net: 0, stake: 0 };
    cur.net += x.outcome.net;
    cur.stake += 200;
    byDay.set(x.date, cur);
  }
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
    count: items.length,
    settled: settled.length,
    normal: normal.length,
    hits,
    hitRate: normal.length ? hits / normal.length : null,
    hitRate95: wilsonInterval(hits, normal.length),
    stake,
    payout,
    refund,
    net,
    roi: stake > 0 ? (payout + refund) / stake : null,
    roiDayBootstrap95: boot.length ? [boot[24], boot[974]] : null,
    trimmedNet: net - maxPayout,
    trimmedRoi: stake > 0 ? (payout + refund - maxPayout) / stake : null,
    logLoss: null,
  };
}

/**
 * 全レースの out-of-sample 適性判定レコードから、すべての組み合わせ仮想戦略を
 * 10万円資金制約・1R200円・反実仮想比較付きで評価する。
 */
export function evaluateEnsembleStrategies(
  records: readonly AptitudeResearchRecord[],
  results: ResultHistory,
  options: { initialBankroll?: number; specs?: EnsembleStrategySpec[] } = {},
): EnsembleEvaluationResult {
  const initialBankroll = options.initialBankroll ?? 100_000;
  const specs = options.specs ?? buildEnsembleSpecs();

  const byRace = new Map<string, AptitudeResearchRecord[]>();
  for (const r of records) {
    const arr = byRace.get(r.raceId) ?? [];
    arr.push(r);
    byRace.set(r.raceId, arr);
  }
  const raceGroups = [...byRace.values()].sort(
    (a, b) => Date.parse(a[0].at) - Date.parse(b[0].at) || a[0].raceId.localeCompare(b[0].raceId),
  );

  // 反実仮想ベースライン（適性なし全モデル投票）を先に算出
  const baselineSpec: EnsembleStrategySpec = {
    id: "combo/all-models-vote/none",
    method: "all-models-vote",
    policy: "none",
    label: METHOD_LABELS["all-models-vote"],
  };
  const baselineByRace = new Map<string, { decision: EnsembleRaceDecision; outcome: TicketSetOutcome | null }>();
  for (const group of raceGroups) {
    const dec = decideEnsembleForRace(baselineSpec, group);
    const res = resultAt(results.get(dec.raceId) ?? []);
    const oc = dec.buy ? scoreTickets(dec.tickets, dec.at, res) : null;
    baselineByRace.set(dec.raceId, { decision: dec, outcome: oc });
  }
  const baselineAllSummary = summarizeDecisionGroup(
    raceGroups.map((g) => ({ date: g[0].date, outcome: baselineByRace.get(g[0].raceId)?.outcome ?? null })),
  );

  const strategies: EnsembleStrategyReport[] = [];

  for (const spec of specs) {
    const decisions = raceGroups.map((g) => decideEnsembleForRace(spec, g));
    const planned = decisions.filter((d) => d.buy);

    const bets: BankrollBet[] = planned.map((d) => ({
      raceId: d.raceId,
      boughtAt: d.at,
      tickets: d.tickets,
      stakePerTicket: 200 / d.tickets.length,
      results: (results.get(d.raceId) ?? []).filter((res) => Date.parse(res.evidence.fetchedAt) > Date.parse(d.at)),
    }));
    const bankrollFull = simulateBoatBankroll(bets, initialBankroll);
    const { ledger: _ledger, ...bankroll } = bankrollFull;
    void _ledger;

    const adoptedItems = planned.map((d) => {
      const res = resultAt(results.get(d.raceId) ?? []);
      return { date: d.date, outcome: scoreTickets(d.tickets, d.at, res) };
    });
    const skippedItems = decisions
      .filter((d) => !d.buy)
      .map((d) => ({ date: d.date, outcome: baselineByRace.get(d.raceId)?.outcome ?? null }));

    const adopted = summarizeDecisionGroup(adoptedItems);
    const skippedCounterfactual = summarizeDecisionGroup(skippedItems);
    const roiLiftVsSkipped =
      adopted.roi !== null && skippedCounterfactual.roi !== null ? adopted.roi - skippedCounterfactual.roi : null;

    // 日ブロックペアブートストラップ（採用群 vs 見送り群反実仮想）
    const dates = [...new Set(decisions.map((d) => d.date))].sort();
    const dayStats = dates.map((day) => {
      let aNet = 0, aStake = 0, sNet = 0, sStake = 0;
      for (const d of decisions) {
        if (d.date !== day) continue;
        if (d.buy) {
          const res = resultAt(results.get(d.raceId) ?? []);
          const oc = scoreTickets(d.tickets, d.at, res);
          if (oc) { aNet += oc.net; aStake += 200; }
        } else {
          const oc = baselineByRace.get(d.raceId)?.outcome ?? null;
          if (oc) { sNet += oc.net; sStake += 200; }
        }
      }
      return { aNet, aStake, sNet, sStake };
    });

    let roiLiftBootstrap95: [number, number] | null = null;
    if (dayStats.length >= 2 && adopted.settled > 0 && skippedCounterfactual.settled > 0) {
      let seed = 20261206;
      const diffs: number[] = [];
      for (let i = 0; i < 1000; i++) {
        let aNet = 0, aStake = 0, sNet = 0, sStake = 0;
        for (let j = 0; j < dayStats.length; j++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          const ds = dayStats[Math.floor((seed / 0x1_0000_0000) * dayStats.length)];
          aNet += ds.aNet; aStake += ds.aStake;
          sNet += ds.sNet; sStake += ds.sStake;
        }
        if (aStake > 0 && sStake > 0) diffs.push(1 + aNet / aStake - (1 + sNet / sStake));
      }
      if (diffs.length >= 200) {
        diffs.sort((a, b) => a - b);
        roiLiftBootstrap95 = [diffs[Math.floor(diffs.length * 0.025)], diffs[Math.floor(diffs.length * 0.975)]];
      }
    }

    const avgParticipatingModels = planned.length
      ? planned.reduce((s, d) => s + d.participatingModels.length, 0) / planned.length
      : null;

    strategies.push({
      spec,
      candidates: decisions.length,
      purchased: bankroll.purchased,
      buyRate: decisions.length ? bankroll.purchased / decisions.length : null,
      avgParticipatingModels,
      bankroll,
      adopted,
      skippedCounterfactual,
      roiLiftVsSkipped,
      roiLiftBootstrap95,
      roiDiffVsAllModelsVote:
        adopted.roi !== null && baselineAllSummary.roi !== null ? adopted.roi - baselineAllSummary.roi : null,
    });
  }

  return {
    version: APTITUDE_VERSION,
    totalRaces: raceGroups.length,
    strategies,
  };
}
