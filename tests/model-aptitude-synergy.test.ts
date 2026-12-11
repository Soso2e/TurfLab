import { describe, expect, it } from "vitest";
import type { BoatResult } from "../packages/shared/src/boatrace";
import type { ResultHistory } from "../packages/shared/src/boatrace-strategy-research";
import {
  APTITUDE_VERSION,
  analyzeCrossModelSynergy,
  buildEnsembleSpecs,
  decideEnsembleForRace,
  evaluateEnsembleStrategies,
  type AptitudeResearchRecord,
  type ModelObservation,
} from "../packages/shared/src/aptitude";

function makeRecord(params: {
  raceId: string;
  date: string;
  modelId: string;
  buyPositive: boolean;
  buyTop30?: boolean;
  buyAvoidWeak?: boolean;
  score: number;
  expectedCappedRoi: number;
  tickets: string[];
  top1Boat: number;
  top5?: { combination: string; probability: number }[];
  conditionKeys?: string[];
}): AptitudeResearchRecord {
  const mk = (buy: boolean) => ({
    buy,
    reason: buy ? ("aptitude-suitable" as const) : ("aptitude-unsuitable" as const),
    threshold: 0,
  });
  return {
    version: APTITUDE_VERSION,
    raceId: params.raceId,
    date: params.date,
    cutoff: `${params.date}T12:00:00+09:00`,
    at: `${params.date}T11:57:00+09:00`,
    modelId: params.modelId,
    verdict: params.buyPositive ? "suitable" : "unsuitable",
    aptitudeScore: params.score,
    expectedCappedRoi: params.expectedCappedRoi,
    confidence: "high",
    summaryReason: "test",
    matchedStrengthKeys: params.buyPositive ? ["boat1:A1"] : [],
    matchedWeaknessKeys: params.buyPositive ? [] : ["boat1:B2"],
    conditionKeys: params.conditionKeys ?? ["boat1:A1", "scenario:in_dominant"],
    tickets: params.tickets,
    probability: params.top5 ? params.top5.slice(0, 2).reduce((s, x) => s + x.probability, 0) : 0.25,
    top1Boat: params.top1Boat,
    top5: params.top5 ?? [
      { combination: params.tickets[0] ?? "1-2-3", probability: 0.15 },
      { combination: params.tickets[1] ?? "1-3-2", probability: 0.1 },
    ],
    nativeAllowed: true,
    policyDecisions: {
      "avoid-weak": mk(params.buyAvoidWeak ?? params.buyPositive),
      positive: mk(params.buyPositive),
      top50: mk(params.buyPositive),
      top30: mk(params.buyTop30 ?? params.buyPositive),
    },
  };
}

function makeResult(date: string, winningCombo: string, payoutYen: number): BoatResult {
  const [b1, b2, b3] = winningCombo.split("-").map(Number);
  const rest = [1, 2, 3, 4, 5, 6].filter((b) => ![b1, b2, b3].includes(b));
  const order = [b1, b2, b3, ...rest];
  return {
    status: "official",
    finishes: order.map((boat, idx) => ({ boat, position: String(idx + 1) })),
    courses: [],
    refundBoats: [],
    payouts: { [winningCombo]: payoutYen },
    evidence: {
      url: "https://example.test/result",
      fetchedAt: `${date}T12:20:00+09:00`,
    },
  };
}

function makeOutcome(tickets: string[], winningCombo: string, payoutYen: number): NonNullable<ModelObservation["outcome"]> {
  const hit = tickets.includes(winningCombo);
  const unit = 200 / tickets.length;
  const payout = hit ? (payoutYen * unit) / 100 : 0;
  return { payout, refund: 0, net: payout - 200, hit, normal: true, order: winningCombo, logLoss: null };
}

describe("cross-model aptitude synergy and ensemble strategies", () => {
  it("computes pairwise overlap, complementarity, ticket agreement, and all-skip characteristics accurately", () => {
    // 3レース × 3モデル（M1, M2, M3）
    // R1: M1 & M2 が採用し「1-2-3」で一致 → 1-2-3的中(1000円), M3は見送り
    // R2: M1見送り, M2単独採用「2-1-3」→ 2-1-3的中(2000円), M3見送り（M2がM1を補完）
    // R3: 全モデル見送り（荒れ条件 boat1:B2）, 実際は 5-6-4(15000円万舟)で全モデル外れ
    const records: AptitudeResearchRecord[] = [
      // R1
      makeRecord({ raceId: "R1", date: "2026-12-01", modelId: "M1", buyPositive: true, score: 0.1, expectedCappedRoi: 0.9, tickets: ["1-2-3", "1-3-2"], top1Boat: 1, conditionKeys: ["boat1:A1"] }),
      makeRecord({ raceId: "R1", date: "2026-12-01", modelId: "M2", buyPositive: true, score: 0.08, expectedCappedRoi: 0.88, tickets: ["1-2-3", "1-2-4"], top1Boat: 1, conditionKeys: ["boat1:A1"] }),
      makeRecord({ raceId: "R1", date: "2026-12-01", modelId: "M3", buyPositive: false, score: -0.05, expectedCappedRoi: 0.72, tickets: ["1-3-2", "1-4-2"], top1Boat: 1, conditionKeys: ["boat1:A1"] }),
      // R2
      makeRecord({ raceId: "R2", date: "2026-12-02", modelId: "M1", buyPositive: false, score: -0.04, expectedCappedRoi: 0.74, tickets: ["1-2-3", "1-3-2"], top1Boat: 1, conditionKeys: ["boat1:A2"] }),
      makeRecord({ raceId: "R2", date: "2026-12-02", modelId: "M2", buyPositive: true, score: 0.12, expectedCappedRoi: 0.95, tickets: ["2-1-3", "2-3-1"], top1Boat: 2, conditionKeys: ["boat1:A2"] }),
      makeRecord({ raceId: "R2", date: "2026-12-02", modelId: "M3", buyPositive: false, score: -0.08, expectedCappedRoi: 0.7, tickets: ["1-2-3", "3-1-2"], top1Boat: 1, conditionKeys: ["boat1:A2"] }),
      // R3 (all skip)
      makeRecord({ raceId: "R3", date: "2026-12-03", modelId: "M1", buyPositive: false, score: -0.1, expectedCappedRoi: 0.65, tickets: ["1-2-3", "1-3-2"], top1Boat: 1, conditionKeys: ["boat1:B2"] }),
      makeRecord({ raceId: "R3", date: "2026-12-03", modelId: "M2", buyPositive: false, score: -0.12, expectedCappedRoi: 0.62, tickets: ["1-2-4", "1-4-2"], top1Boat: 1, conditionKeys: ["boat1:B2"] }),
      makeRecord({ raceId: "R3", date: "2026-12-03", modelId: "M3", buyPositive: false, score: -0.15, expectedCappedRoi: 0.6, tickets: ["2-1-3", "2-3-1"], top1Boat: 2, conditionKeys: ["boat1:B2"] }),
    ];

    const results: ResultHistory = new Map([
      ["R1", [makeResult("2026-12-01", "1-2-3", 1000)]],
      ["R2", [makeResult("2026-12-02", "2-1-3", 2000)]],
      ["R3", [makeResult("2026-12-03", "5-6-4", 15000)]],
    ]);

    const outcomes = new Map<string, NonNullable<ModelObservation["outcome"]>>();
    for (const r of records) {
      const win = r.raceId === "R1" ? ["1-2-3", 1000] : r.raceId === "R2" ? ["2-1-3", 2000] : ["5-6-4", 15000];
      outcomes.set(`${r.modelId}|${r.raceId}`, makeOutcome(r.tickets, win[0] as string, win[1] as number));
    }

    const report = analyzeCrossModelSynergy(records, outcomes, results, "positive");

    expect(report.totalRaces).toBe(3);
    expect(report.totalModels).toBe(3);

    // M1 vs M2: R1両方採用, R2はM2のみ採用 → Jaccard = 1 / (1 + 0 + 1) = 0.5
    const pair12 = report.overlapPairs.find((p) => p.modelA === "M1" && p.modelB === "M2")!;
    expect(pair12.bothBuy).toBe(1);
    expect(pair12.onlyA).toBe(0);
    expect(pair12.onlyB).toBe(1);
    expect(pair12.jaccard).toBeCloseTo(0.5, 5);
    expect(pair12.onlyBSettled).toBe(1);
    expect(pair12.onlyBRoi).toBeCloseTo(10.0, 5); // 2000円×100/100=2000 / 200 = 1000%
    expect(pair12.aMissBHitCount).toBe(1);

    // M2単独採用貢献: R2が単独採用
    const u2 = report.modelUniqueContributions.find((u) => u.modelId === "M2")!;
    expect(u2.soloAdoptedRaces).toBe(1);
    expect(u2.soloHitRate).toBe(1);

    // 買い目一致精度: 2モデル一致（R1の「1-2-3」のみ）は 1/1 = 100%的中, ROI 1000%
    const agree2 = report.ticketAgreementBuckets.find((b) => b.minModels === 2)!;
    expect(agree2.aptitudeTicketCount).toBe(1);
    expect(agree2.aptitudeHits).toBe(1);
    expect(agree2.aptitudeHitRate).toBe(1);
    expect(agree2.aptitudeRoi).toBeCloseTo(10.0, 5);

    // 全見送り特徴: R3のみ全見送り (1/3), 荒れ(万舟率100%), 反実仮想ROI 0%
    expect(report.allSkip.allSkipRaces).toBe(1);
    expect(report.allSkip.allSkipShare).toBeCloseTo(1 / 3, 5);
    expect(report.allSkip.allSkipCounterfactual.roi).toBe(0);
    expect(report.allSkip.allSkipStructure.upset10kRate).toBe(1);
    expect(report.allSkip.anyBuyStructure.boat1WinRate).toBeCloseTo(0.5, 5);
  });

  it("evaluates all 22 ensemble strategies deterministically with zero leakage and strict all-skip handling", () => {
    const specs = buildEnsembleSpecs();
    expect(specs.length).toBe(22);

    // R1: M1(score 0.05, exp 0.95) & M2(score 0.12, exp 0.85) が採用、1-2-3 で一致
    const r1 = [
      makeRecord({
        raceId: "R1",
        date: "2026-12-01",
        modelId: "M1",
        buyPositive: true,
        score: 0.05,
        expectedCappedRoi: 0.95,
        tickets: ["1-2-3", "1-3-2"],
        top1Boat: 1,
        top5: [
          { combination: "1-2-3", probability: 0.25 },
          { combination: "1-3-2", probability: 0.2 },
        ],
      }),
      makeRecord({
        raceId: "R1",
        date: "2026-12-01",
        modelId: "M2",
        buyPositive: true,
        score: 0.12,
        expectedCappedRoi: 0.85,
        tickets: ["1-2-3", "1-2-4"],
        top1Boat: 1,
        top5: [
          { combination: "1-2-3", probability: 0.3 },
          { combination: "1-2-4", probability: 0.15 },
        ],
      }),
    ];

    // R2: 全モデル見送り
    const r2 = [
      makeRecord({ raceId: "R2", date: "2026-12-02", modelId: "M1", buyPositive: false, score: -0.1, expectedCappedRoi: 0.65, tickets: ["1-2-3", "1-3-2"], top1Boat: 1 }),
      makeRecord({ raceId: "R2", date: "2026-12-02", modelId: "M2", buyPositive: false, score: -0.08, expectedCappedRoi: 0.68, tickets: ["1-2-4", "1-4-2"], top1Boat: 1 }),
    ];

    // best-score は M2（score 0.12 > 0.05）、best-expected は M1（exp 0.95 > 0.85）
    const bestScoreSpec = specs.find((s) => s.id === "combo/best-score/positive")!;
    const bestExpSpec = specs.find((s) => s.id === "combo/best-expected/positive")!;
    const cons2Spec = specs.find((s) => s.id === "combo/consensus-2plus/positive")!;
    const cons3Spec = specs.find((s) => s.id === "combo/consensus-3plus/positive")!;

    expect(decideEnsembleForRace(bestScoreSpec, r1).participatingModels).toEqual(["M2"]);
    expect(decideEnsembleForRace(bestExpSpec, r1).participatingModels).toEqual(["M1"]);
    expect(decideEnsembleForRace(cons2Spec, r1).tickets).toEqual(["1-2-3"]);
    expect(decideEnsembleForRace(cons3Spec, r1).buy).toBe(false);

    // 全見送りレースでは全適性組み合わせ戦略が見送り（対照 all-models-vote のみ購入）
    for (const spec of specs) {
      const dec = decideEnsembleForRace(spec, r2);
      if (spec.method === "all-models-vote") expect(dec.buy).toBe(true);
      else expect(dec.buy).toBe(false);
    }

    // 10万円資金制約リプレイ（R1で 1-2-3 1000円的中 → consensus-2plus は1点200円なので払戻2000円、純利益+1800円）
    const results: ResultHistory = new Map([
      ["R1", [makeResult("2026-12-01", "1-2-3", 1000)]],
      ["R2", [makeResult("2026-12-02", "5-6-4", 15000)]],
    ]);
    const evalRes = evaluateEnsembleStrategies([...r1, ...r2], results);
    const cons2Report = evalRes.strategies.find((s) => s.spec.id === "combo/consensus-2plus/positive")!;
    expect(cons2Report.purchased).toBe(1);
    expect(cons2Report.bankroll.net).toBe(1800);
    expect(cons2Report.adopted.roi).toBeCloseTo(10.0, 5);
    expect(cons2Report.skippedCounterfactual.settled).toBe(1);
    expect(cons2Report.skippedCounterfactual.roi).toBe(0);
  });
});
