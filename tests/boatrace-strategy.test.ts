import { describe, expect, it } from "vitest";
import { BOATS, type BoatRecord, type BoatResult } from "../packages/shared/src/boatrace";
import { candidateSpecs, decideStrategy, passesStrategyGates, strategySpecs, STRATEGY_VERSION, type StrategyForecast, type StrategySpec } from "../packages/shared/src/boatrace-strategy";
import { buildStrategyForecasts, evaluateStrategies, summarizeStrategy } from "../packages/shared/src/boatrace-strategy-research";
import type { BenchmarkModelSpec } from "../packages/shared/src/boatrace-model-benchmark";

const at = (date: string, hour: number) => `${date}T${hour}:00:00+09:00`;
function forecast(id: string, date = "2026-12-02", score = 0.2): StrategyForecast {
  return { raceId: id, date, modelId: "test", cutoff: at(date, 12), at: at(date, 11),
    tickets: ["1-2-3", "1-3-2"], probability: 0.2,
    distribution: [{ combination: "1-2-3", probability: 0.1 }, { combination: "1-3-2", probability: 0.1 }, { combination: "2-1-3", probability: 0.8 }],
    existingScore: score, modelScore: score, existingAllowed: true, nativeAllowed: true,
    conditions: ["venue:01", "boat1:A1"] };
}
function result(date: string, payout = 0, hour = 13): BoatResult {
  return { status: "official", evidence: { url: "https://www.boatrace.jp/", fetchedAt: at(date, hour) },
    payouts: { [payout ? "1-2-3" : "2-1-3"]: payout || 500 }, refundBoats: [], courses: [],
    finishes: (payout ? [1, 2, 3] : [2, 1, 3]).map((boat, i) => ({ boat, position: String(i + 1) })) };
}
function race(id: string, date: string): BoatRecord {
  return { id, date, venue: "01", venueName: "test", number: 1, cutoff: at(date, 12),
    program: { url: "https://www.boatrace.jp/", fetchedAt: at(date, 10) },
    entries: BOATS.map((boat) => ({ boat, name: "test", grade_original: "A1" })), result: result(date) };
}

describe("boat strategy research", () => {
  it("registers all models with independent 100k accounts and all six historical target rates", () => {
    const specs = strategySpecs(["a", "b"]);
    expect(specs).toHaveLength(26);
    expect(new Set(specs.map((s) => s.id)).size).toBe(26);
    expect(specs.every((s) => s.initial === 100_000 && s.cost === 200)).toBe(true);
    expect(specs.filter((s) => s.modelId === "a" && s.selection === "model").map((s) => s.targetRate)).toEqual([100, 75, 50, 30, 20, 10]);
  });
  it("ignores same-day/future scores and leaves quantile ties intact instead of using future ranks", () => {
    const spec = strategySpecs(["test"]).find((s) => s.selection === "model" && s.targetRate === 50)!;
    const history = Array.from({ length: 30 }, (_, i) => forecast(`h${i}`, "2026-12-01", i < 15 ? 0.1 : 0.2));
    const d = decideStrategy(spec, forecast("a"), history);
    expect(d).toMatchObject({ buy: true, threshold: 0.2, calibrationCount: 30 });
    expect(decideStrategy(spec, forecast("a"), [...history, forecast("future", "2026-12-03", 100), forecast("same", "2026-12-02", 100)])).toEqual(d);
    expect(decideStrategy(spec, forecast("low", "2026-12-02", 0.1), history).reason).toBe("below-threshold");
    expect(decideStrategy(spec, forecast("warm"), history.slice(1)).reason).toBe("threshold-warmup");
  });
  it("separates existing gate from an ungated model policy", () => {
    const f = { ...forecast("a"), existingAllowed: false };
    const specs = strategySpecs(["test"]);
    expect(decideStrategy(specs.find((s) => s.selection === "none")!, f, []).buy).toBe(true);
    expect(decideStrategy(specs.find((s) => s.selection === "existing" && s.targetRate === 100)!, f, []).reason).toBe("existing-gate");
  });
  it("records unfunded counterfactuals without crediting their payouts, then resumes using actual cash", () => {
    const fs = [forecast("a"), { ...forecast("b"), at: at("2026-12-02", 12), cutoff: at("2026-12-02", 13) },
      { ...forecast("c"), at: at("2026-12-02", 14), cutoff: at("2026-12-02", 15) }];
    const rs = new Map([["a", [result("2026-12-02", 500)]], ["b", [result("2026-12-02", 50_000)]], ["c", [result("2026-12-02", 0, 16)]]]);
    const spec = { ...strategySpecs(["test"])[0], initial: 200 };
    const report = evaluateStrategies(fs, rs, [spec]).reports[0];
    expect(report.bankroll).toMatchObject({ purchased: 2, cash: 300, insufficient: 1, maxDrawdown: 200 });
    expect(report.reasons["insufficient-bankroll"]).toBe(1);
    expect(report.skipped).toMatchObject({ settled: 1, payout: 50_000 });
    expect(report.performance.payout).toBe(500);
  });
  it("keeps missing results pending and reports refunds separately from normal hit rate/streak", () => {
    const voided = { ...result("2026-12-02"), status: "void" as const };
    const s = evaluateStrategies([forecast("pending"), forecast("void")], new Map([["void", [voided]]]), [strategySpecs(["test"])[0]]).reports[0];
    expect(s.bankroll).toMatchObject({ cash: 99_800, pending: 200, refund: 200, purchased: 2 });
    expect(s.performance).toMatchObject({ normal: 0, hits: 0, hitRate: null, maxLosingStreak: 0 });
  });
  it("quarantines results timestamped before the prediction from both metrics and funding", () => {
    const f = forecast("invalid"), early = result(f.date, 50_000, 10);
    const r = evaluateStrategies([f], new Map([[f.raceId, [early]]]), [strategySpecs(["test"])[0]]).reports[0];
    expect(r.bankroll).toMatchObject({ purchased: 1, settled: 0, pending: 200, payout: 0 });
    expect(r.performance).toMatchObject({ settled: 0, pending: 1, roi: null, payout: 0 });
  });
  it("separates probabilistic calibration from fixed-ticket baselines and measures jackpot dependence", () => {
    const f = forecast("a"), r = new Map([["a", [result("2026-12-02", 10_000)]]]);
    expect(summarizeStrategy([f], r)).toMatchObject({ normal: 1, hits: 1, probabilityCount: 1,
      largestPayoutShare: 1, netWithoutLargestPayout: -200 });
    expect(summarizeStrategy([{ ...f, probability: null, distribution: null }], r)).toMatchObject({ probabilityCount: 0, brier: null, logLoss: null });
  });
  it("never passes target results or late exhibition into a prediction and trains only as-of labels", () => {
    const a = race("a", "2026-12-01"), b = race("b", "2026-12-02"), future = race("future", "2026-12-03");
    b.exhibition = { entries: BOATS.map((boat) => ({ boat, course: boat, st: ".10", flying: false })), evidence: { url: "https://www.boatrace.jp/", fetchedAt: at(b.date, 13) } };
    const trainingIds: string[][] = [];
    const spec: BenchmarkModelSpec = { id: "test", label: "test", role: "candidate",
      fit: (samples) => { trainingIds.push(samples.map((s) => s.race.id)); return {}; },
      predict: (_, r, f) => { expect(r.result).toBeUndefined(); expect(r.exhibition).toBeUndefined(); expect(f.hasCompleteExhibition).toBe(false);
        return { distribution: forecast("unused").distribution! }; } };
    const results = new Map([[a.id, [a.result!]], [b.id, [b.result!]], [future.id, [future.result!]]]);
    const first = buildStrategyForecasts([a, b, future], results, { from: b.date, to: b.date, models: [spec] });
    const changed = buildStrategyForecasts([a, { ...b, result: result(b.date, 50_000) }, future], new Map([...results, [b.id, [result(b.date, 50_000)]]]), { from: b.date, to: b.date, models: [spec] });
    expect(first.forecasts).toEqual(changed.forecasts);
    expect(trainingIds).toEqual([["a"], ["a"]]);
  });
  it("uses historical result revisions available at the fold start instead of a later correction", () => {
    const a = race("a", "2026-12-01"), b = race("b", "2026-12-02");
    const original = result(a.date, 500), correction = result("2026-12-03", 0);
    const captured: number[][] = [];
    const spec: BenchmarkModelSpec = { id: "test", label: "test", role: "candidate",
      fit: (samples) => { captured.push([...samples[0].order]); return {}; },
      predict: () => ({ distribution: forecast("unused").distribution! }) };
    buildStrategyForecasts([a, b], new Map([[a.id, [correction, original]]]), { from: b.date, to: b.date, models: [spec] });
    expect(captured).toEqual([[1, 2, 3]]);
  });
  it("captures only open-window races and replays frozen purchase decisions despite revised scores", () => {
    const a = race("a", "2026-12-01"), b = race("b", "2026-12-02");
    const spec: BenchmarkModelSpec = { id: "test", label: "test", role: "candidate", fit: () => ({}), predict: () => ({ distribution: forecast("unused").distribution! }) };
    const opts = { from: b.date, to: b.date, models: [spec] };
    const rs = new Map([[a.id, [a.result!]], [b.id, [b.result!]]]);
    expect(buildStrategyForecasts([a, b], rs, { ...opts, captureAt: at(b.date, 11) }).forecasts).toHaveLength(0);
    const built = buildStrategyForecasts([a, b], rs, { ...opts, captureAt: `${b.date}T11:59:00+09:00` });
    expect(built.forecasts).toHaveLength(1);
    const s = strategySpecs(["test"])[0], f = built.forecasts[0];
    const d = decideStrategy(s, f, []);
    const report = evaluateStrategies([{ ...f, nativeAllowed: false }], rs, [s], { frozen: [d] });
    expect(report.reports[0].bankroll.purchased).toBe(1);
    expect(() => evaluateStrategies([f], rs, [s], { frozen: [] })).toThrow("frozen decision");
  });
  it("reports paired model hits by prediction overlap on the same normal-result cohort", () => {
    const f = forecast("a"), g = { ...f, modelId: "other" };
    const report = evaluateStrategies([f, g], new Map([["a", [result(f.date, 500)]]]), strategySpecs(["test", "other"]).filter((s) => s.selection === "none"));
    expect(report.agreement[0].groups[2]).toMatchObject({ count: 1, hitsA: 1, hitsB: 1, hitRateA: 1, hitRateB: 1 });
  });
  it("evaluates pre-cutoff gates on cutoff hour and condition tags without reading results or state", () => {
    const f = forecast("a");
    expect(passesStrategyGates(f, undefined)).toBe(true);
    expect(passesStrategyGates(f, [])).toBe(true);
    expect(passesStrategyGates(f, [{ kind: "exclude-cutoff-hour-jst", hours: [12] }])).toBe(false);
    expect(passesStrategyGates(f, [{ kind: "exclude-cutoff-hour-jst", hours: [11] }])).toBe(true);
    expect(passesStrategyGates(f, [{ kind: "require-cutoff-hour-jst", hours: [12] }])).toBe(true);
    expect(passesStrategyGates(f, [{ kind: "require-cutoff-hour-jst", hours: [15, 16] }])).toBe(false);
    const withScenario = { ...f, conditions: [...f.conditions, "scenario:in_dominant"] };
    expect(passesStrategyGates(withScenario, [{ kind: "require-condition", condition: "scenario:in_dominant" }])).toBe(true);
    expect(passesStrategyGates(f, [{ kind: "require-condition", condition: "scenario:in_dominant" }])).toBe(false);
    expect(passesStrategyGates(f, [{ kind: "exclude-condition", condition: "boat1:A1" }])).toBe(false);
  });
  it("reports gate-blocked separately from threshold and existing-gate reasons", () => {
    const gated: StrategySpec = { id: "B13/existing/100+exclude-noon", version: STRATEGY_VERSION,
      modelId: "test", selection: "existing", targetRate: 100, initial: 100_000, cost: 200,
      gates: [{ kind: "exclude-cutoff-hour-jst", hours: [11, 12, 13, 14] }] };
    expect(decideStrategy(gated, forecast("a"), []).reason).toBe("gate-blocked");
    const afternoon = { ...forecast("b"), cutoff: at("2026-12-02", 16) };
    expect(decideStrategy(gated, afternoon, []).buy).toBe(true);
    const blocked = { ...forecast("c"), existingAllowed: false };
    expect(decideStrategy(gated, blocked, []).reason).toBe("existing-gate");
  });
  it("registers ten candidate specs with disjoint IDs and only pre-cutoff gates", () => {
    const cs = candidateSpecs();
    expect(cs).toHaveLength(10);
    const baselineIds = new Set(strategySpecs(["B13", "B01", "FIXED123", "B13v3Ex"]).map((s) => s.id));
    expect(cs.every((c) => !baselineIds.has(c.id))).toBe(true);
    expect(new Set(cs.map((c) => c.id)).size).toBe(10);
    expect(cs.every((c) => (c.gates?.length ?? 0) >= 1)).toBe(true);
    expect(cs.every((c) => c.initial === 100_000 && c.cost === 200)).toBe(true);
  });
  it("resamples day blocks with variation even when the number of days is a power of two", () => {
    const fs = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map((d) => forecast(d, d));
    const rs = new Map(fs.map((f, i) => [f.raceId, [result(f.date, i === 0 ? 10_000 : 0)]]));
    const a = summarizeStrategy(fs, rs), b = summarizeStrategy(fs, rs);
    expect(a.roiDayBootstrap95).toEqual(b.roiDayBootstrap95);
    expect(a.roiDayBootstrap95![0]).toBeLessThan(a.roiDayBootstrap95![1]);
  });
});
