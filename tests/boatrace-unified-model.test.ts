import { describe, expect, it } from "vitest";
import type { BoatResult } from "../packages/shared/src/boatrace";
import {
  candidateSpecs,
  decideStrategy,
  decideUnifiedModel,
  exampleEvUnifiedModels,
  strategySpecs,
  ticketProbabilitiesFromDistribution,
  toUnifiedModelSpec,
  UNIFIED_MODEL_SPEC_VERSION,
  validateUnifiedModelSpec,
  type PreCutoffOddsByType,
  type StrategyForecast,
  type UnifiedModelSpec,
} from "../packages/shared/src/boatrace-strategy";
import { evaluateUnifiedModels } from "../packages/shared/src/boatrace-strategy-research";

const at = (date: string, hour: number) => `${date}T${String(hour).padStart(2, "0")}:00:00+09:00`;

function makeForecast(id: string, date = "2026-12-10", overrides: Partial<StrategyForecast> = {}): StrategyForecast {
  return {
    raceId: id,
    date,
    modelId: "B13v3Ex",
    cutoff: at(date, 16),
    at: at(date, 15),
    tickets: ["1-2-3", "1-3-2"],
    probability: 0.25,
    distribution: [
      { combination: "1-2-3", probability: 0.15 },
      { combination: "1-3-2", probability: 0.10 },
      { combination: "1-2-4", probability: 0.08 },
      { combination: "2-1-3", probability: 0.05 },
    ],
    existingScore: 0.7,
    existingAllowed: true,
    modelScore: 0.25,
    nativeAllowed: true,
    conditions: ["venue:21", "boat1:A1", "scenario:in_dominant"],
    ...overrides,
  };
}

function makeResult(date: string, hour = 17, overrides: Partial<BoatResult> = {}): BoatResult {
  return {
    status: "official",
    evidence: { url: "https://www.boatrace.jp/", fetchedAt: at(date, hour) },
    payouts: { "1-2-3": 1200 },
    researchPayouts: { exacta: { "1-2": 450 }, trio: { "1-2-3": 320 } },
    refundBoats: [],
    courses: [],
    finishes: [1, 2, 3].map((boat, i) => ({ boat, position: String(i + 1) })),
    ...overrides,
  };
}

describe("UnifiedModelSpec (Issue #192)", () => {
  it("preserves legacy StrategySpec behavior via toUnifiedModelSpec", () => {
    const legacy = strategySpecs(["B13v3Ex"]).find((s) => s.selection === "none")!;
    const unified = toUnifiedModelSpec(legacy);
    const f2 = makeForecast("r2");
    const f1 = makeForecast("r1", "2026-12-10", { tickets: ["1-2-3"] });

    expect(decideStrategy(legacy, f2, []).buy).toBe(true);
    const d2 = decideUnifiedModel(unified, f2);
    expect(d2.buy).toBe(true);
    expect(d2.totalStakeYen).toBe(200);
    expect(d2.bets.map((b) => [b.combination, b.stakeYen])).toEqual([
      ["1-2-3", 100],
      ["1-3-2", 100],
    ]);

    const d1 = decideUnifiedModel(unified, f1);
    expect(d1.buy).toBe(true);
    expect(d1.totalStakeYen).toBe(200);
    expect(d1.bets.map((b) => [b.combination, b.stakeYen])).toEqual([["1-2-3", 200]]);

    // Candidate spec gate-blocked parity
    const gatedLegacy = candidateSpecs().find((c) => c.id === "B13v3Ex/none/100+in-dominant")!;
    const gatedUnified = toUnifiedModelSpec(gatedLegacy);
    const blockedForecast = makeForecast("r3", "2026-12-10", { conditions: ["venue:21"] });
    expect(decideStrategy(gatedLegacy, blockedForecast, []).reason).toBe("gate-blocked");
    expect(decideUnifiedModel(gatedUnified, blockedForecast).reason).toBe("gate-blocked");
  });

  it("aggregates trifecta distribution into exacta and trio probabilities", () => {
    const dist = [
      { combination: "1-2-3", probability: 0.15 },
      { combination: "1-3-2", probability: 0.10 },
      { combination: "1-2-4", probability: 0.08 },
      { combination: "2-1-3", probability: 0.05 },
    ];
    const exacta = ticketProbabilitiesFromDistribution(dist, "exacta");
    expect(exacta.get("1-2")).toBeCloseTo(0.23, 10);
    expect(exacta.get("1-3")).toBeCloseTo(0.10, 10);
    expect(exacta.get("2-1")).toBeCloseTo(0.05, 10);

    const trio = ticketProbabilitiesFromDistribution(dist, "trio");
    expect(trio.get("1-2-3")).toBeCloseTo(0.30, 10);
    expect(trio.get("1-2-4")).toBeCloseTo(0.08, 10);
  });

  it("selects only tickets where estimatedProbability * odds > evThreshold", () => {
    const spec: UnifiedModelSpec = {
      id: "ev-test",
      version: "1.0.0",
      specVersion: UNIFIED_MODEL_SPEC_VERSION,
      selection: { mode: "ev-only" },
      prediction: { baseModelId: "B13v3Ex", usePreCutoffOdds: true, probabilitySource: "distribution" },
      betting: {
        ticketTypes: ["trifecta"],
        selectionRule: "expected-value",
        evThreshold: 1.1,
        minProbability: 0.06,
        maxTicketsPerRace: 2,
        sizing: { kind: "ev-proportional", baseStake: 100, maxStakePerTicket: 400, roundTo: 100 },
      },
      initialBankroll: 100_000,
    };

    const odds: PreCutoffOddsByType = {
      trifecta: {
        "1-2-3": 10.0, // EV = 0.15 * 10 = 1.50 (> 1.1)
        "1-3-2": 11.0, // EV = 0.10 * 11 = 1.10 (not > 1.1)
        "1-2-4": 15.0, // EV = 0.08 * 15 = 1.20 (> 1.1)
        "2-1-3": 40.0, // prob 0.05 < minProbability 0.06 -> excluded
      },
    };

    const d = decideUnifiedModel(spec, makeForecast("r1"), { odds });
    expect(d.buy).toBe(true);
    expect(d.bets.map((b) => b.combination)).toEqual(["1-2-3", "1-2-4"]);
    expect(d.bets[0].expectedValue).toBeCloseTo(1.5, 10);
    expect(d.bets[0].stakeYen).toBe(100); // floor(100 * (1.5 / 1.1) / 100) * 100 = 100
    expect(d.totalStakeYen).toBe(200);

    // No positive EV -> skip
    const lowOdds: PreCutoffOddsByType = {
      trifecta: { "1-2-3": 5.0, "1-3-2": 5.0, "1-2-4": 5.0, "2-1-3": 5.0 },
    };
    expect(decideUnifiedModel(spec, makeForecast("r2"), { odds: lowOdds })).toMatchObject({
      buy: false,
      reason: "no-positive-ev",
      totalStakeYen: 0,
    });

    // Missing odds -> skip
    expect(decideUnifiedModel(spec, makeForecast("r3"))).toMatchObject({
      buy: false,
      reason: "missing-odds",
    });
  });

  it("supports fractional Kelly sizing and gate filtering", () => {
    const spec: UnifiedModelSpec = {
      id: "kelly-test",
      version: "1.0.0",
      specVersion: UNIFIED_MODEL_SPEC_VERSION,
      selection: {
        mode: "ev-only",
        gates: [{ kind: "exclude-cutoff-hour-jst", hours: [11, 12, 13, 14] }],
      },
      prediction: { baseModelId: "B13v3Ex", usePreCutoffOdds: true, probabilitySource: "distribution" },
      betting: {
        ticketTypes: ["exacta"],
        selectionRule: "expected-value",
        evThreshold: 1.0,
        maxTicketsPerRace: 1,
        sizing: { kind: "kelly", fraction: 0.25, maxStakeFraction: 0.05, roundTo: 100 },
      },
      initialBankroll: 100_000,
    };

    const noonForecast = makeForecast("noon", "2026-12-10", { cutoff: at("2026-12-10", 13), at: at("2026-12-10", 12) });
    expect(decideUnifiedModel(spec, noonForecast, { odds: { exacta: { "1-2": 10 } } }).reason).toBe("gate-blocked");

    // exacta "1-2" prob = 0.23, odds = 6.0 -> EV = 1.38 > 1.0
    // fullKelly = (1.38 - 1) / (6 - 1) = 0.076; quarterKelly = 0.019 -> 1900 yen
    const d = decideUnifiedModel(spec, makeForecast("pm"), { odds: { exacta: { "1-2": 6.0 } }, bankrollYen: 100_000 });
    expect(d.buy).toBe(true);
    expect(d.bets).toHaveLength(1);
    expect(d.bets[0]).toMatchObject({ ticketType: "exacta", combination: "1-2", stakeYen: 1900 });
  });

  it("validates unified model specs and example presets", () => {
    for (const preset of exampleEvUnifiedModels()) {
      expect(() => validateUnifiedModelSpec(preset)).not.toThrow();
    }
    const invalid: UnifiedModelSpec = {
      ...exampleEvUnifiedModels()[0],
      prediction: { baseModelId: "B13v3Ex", usePreCutoffOdds: false, probabilitySource: "distribution" },
    };
    expect(() => validateUnifiedModelSpec(invalid)).toThrow("usePreCutoffOdds=true");
  });

  it("evaluates mixed-ticket EV models and guards against missing research payouts", () => {
    const spec: UnifiedModelSpec = {
      id: "mixed-ev",
      version: "1.0.0",
      specVersion: UNIFIED_MODEL_SPEC_VERSION,
      selection: { mode: "ev-only" },
      prediction: { baseModelId: "B13v3Ex", usePreCutoffOdds: true, probabilitySource: "distribution" },
      betting: {
        ticketTypes: ["exacta", "trio"],
        selectionRule: "expected-value",
        evThreshold: 1.05,
        maxTicketsPerRace: 2,
        sizing: { kind: "fixed", stakePerTicket: 200 },
      },
      initialBankroll: 1000,
    };

    const f1 = makeForecast("r1", "2026-12-10");
    const f2 = makeForecast("r2", "2026-12-11");
    const oddsByRace = new Map<string, PreCutoffOddsByType>([
      ["r1", { exacta: { "1-2": 5.0 }, trio: { "1-2-3": 4.0 } }], // exacta EV=1.15, trio EV=1.20
      ["r2", { exacta: { "1-2": 5.0 }, trio: { "1-2-3": 4.0 } }],
    ]);
    const results = new Map<string, BoatResult[]>([
      ["r1", [makeResult("2026-12-10", 17)]],
      ["r2", [makeResult("2026-12-11", 17, { researchPayouts: undefined })]],
    ]);

    const { reports } = evaluateUnifiedModels([f1, f2], results, [spec], { oddsByRace });
    const r = reports[0];
    expect(r.purchased).toBe(2);
    expect(r.settled).toBe(1);
    expect(r.missingEvidence).toBe(1);
    expect(r.hits).toBe(1);
    // r1 stake=400, payout = (450 + 320) * 200 / 100 = 1540
    expect(r.stake).toBe(800);
    expect(r.payout).toBe(1540);
    expect(r.net).toBe(1540 - 400); // r2 is pending due to missing researchPayouts evidence
  });
});
