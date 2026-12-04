import { describe, expect, it } from "vitest";
import { BOATS, type BoatRecord } from "../packages/shared/src/boatrace";
import {
  convertBackfillToBoatRecord,
  formatBenchmarkMarkdown,
  getStandardBenchmarkModels,
  mergeBackfillAndArchives,
  runModelBenchmark,
  scoreRankAccuracy,
  type RawBackfillRace,
} from "../packages/shared/src/boatrace-model-benchmark";

function makeRawBackfill(id: string, date: string, order: [number, number, number], tilts?: Record<string, number>): RawBackfillRace {
  return {
    id,
    date,
    venue: "15",
    venueName: "丸亀",
    number: 1,
    cutoff: `${date}T15:00:00+09:00`,
    racelist: BOATS.map((b) => ({ boat: b, name: `R${b}`, grade: b <= 2 ? "A1" : "B1" })),
    beforeinfo: {
      entries: BOATS.map((b) => ({ boat: b, course: b, st: `.1${b}`, flying: false })),
      times: Object.fromEntries(BOATS.map((b) => [String(b), 6.7 + b * 0.02])),
      ...(tilts ? { tilts } : {}),
    },
    result: {
      status: "official",
      courses: BOATS.map((b) => ({ boat: b, course: b, st: `.1${b}`, flying: false })),
      finishes: [
        { boat: order[0], position: 1 },
        { boat: order[1], position: 2 },
        { boat: order[2], position: 3 },
        { boat: 4, position: 4 },
        { boat: 5, position: 5 },
        { boat: 6, position: 6 },
      ],
      refundBoats: [],
      payouts: { [order.join("-")]: 1000 },
    },
  };
}

describe("boatrace-model-benchmark", () => {
  it("preserves exhibition tilts when converting backfill races and prefers valid archives on merge", () => {
    const bf1 = convertBackfillToBoatRecord(makeRawBackfill("2026-11-23-15-1", "2026-11-23", [1, 2, 3], { "4": 0.5, "6": -0.5 }));
    expect(bf1.exhibition?.tilts?.[4]).toBe(0.5);
    expect(bf1.exhibition?.tilts?.[6]).toBe(-0.5);

    const bf2 = convertBackfillToBoatRecord(makeRawBackfill("2026-11-23-15-2", "2026-11-23", [1, 2, 3]));
    const arValid: BoatRecord = {
      ...bf1,
      venueName: "丸亀(archive)",
      program: { url: "u", fetchedAt: "2026-11-23T14:00:00+09:00" },
    };
    const arPostCutoff: BoatRecord = {
      ...bf2,
      venueName: "丸亀(late)",
      program: { url: "u", fetchedAt: "2026-11-23T16:00:00+09:00" }, // after cutoff 15:00
    };

    const merged = mergeBackfillAndArchives([bf1, bf2], [arValid, arPostCutoff]);
    expect(merged.races).toHaveLength(2);
    expect(merged.races.find((r) => r.id === "2026-11-23-15-1")?.venueName).toBe("丸亀(archive)");
    expect(merged.races.find((r) => r.id === "2026-11-23-15-2")?.venueName).toBe("丸亀");
    expect(merged.sources).toEqual({ backfillOnly: 0, archivePreferred: 1, backfillRepaired: 1 });
  });

  it("scores 1st, conditional 2nd, exacta, and conditional 3rd accuracy consistently", () => {
    const dist = [
      { combination: "1-2-3", probability: 0.4 },
      { combination: "1-3-2", probability: 0.3 },
      { combination: "2-1-3", probability: 0.2 },
      { combination: "2-3-1", probability: 0.1 },
    ];
    const ra = scoreRankAccuracy(dist, [1, 2, 3]);
    expect(ra.firstHit).toBe(true);
    expect(ra.secondCondHit).toBe(true);
    expect(ra.exactaHit).toBe(true);
    expect(ra.thirdCondHit).toBe(true);
    expect(ra.firstLogLoss).toBeCloseTo(-Math.log(0.7), 10);
    expect(ra.secondCondLogLoss).toBeCloseTo(-Math.log(0.4 / 0.7), 10);
    expect(ra.thirdCondLogLoss).toBeCloseTo(0, 10);
  });

  it("runs expanding-window benchmark across models and formats markdown tables", () => {
    const races = [
      convertBackfillToBoatRecord(makeRawBackfill("2026-11-20-15-1", "2026-11-20", [1, 2, 3])),
      convertBackfillToBoatRecord(makeRawBackfill("2026-11-20-15-2", "2026-11-20", [1, 3, 2])),
      convertBackfillToBoatRecord(makeRawBackfill("2026-11-21-15-1", "2026-11-21", [1, 2, 3])),
      convertBackfillToBoatRecord(makeRawBackfill("2026-11-22-15-1", "2026-11-22", [1, 2, 3])),
    ];
    const models = getStandardBenchmarkModels();
    const report = runModelBenchmark(races, models, { evalFrom: "2026-11-21" });
    expect(report.evaluatedRaces).toBe(2);
    expect(report.overall.B13v3Ex.settled).toBe(2);
    expect(report.overall.B13v3Ex.evaluated).toBe(2);
    expect(report.overall.B13v3Ex.firstHitRate).toBe(1);
    expect(report.overall.B11.evaluated).toBe(2);
    expect(report.overall.B11.applied + report.overall.B11.skipped).toBe(2);
    const md = formatBenchmarkMarkdown(report, models);
    expect(md).toContain("B13v3Ex");
    expect(md).toContain("B13Ens");
    expect(md).toContain("B11");
    expect(md).toContain("2着条件的中");
  });

  it("exports replay picks without training on results unavailable at the evaluation day", () => {
    const early = convertBackfillToBoatRecord(makeRawBackfill("early", "2026-11-20", [1, 2, 3]));
    const late = convertBackfillToBoatRecord(makeRawBackfill("late", "2026-11-20", [1, 3, 2]));
    late.result!.evidence.fetchedAt = "2026-11-21T16:00:00+09:00";
    const target = convertBackfillToBoatRecord(makeRawBackfill("target", "2026-11-21", [1, 2, 3]));
    const trainingIds: string[][] = [];
    const picks: unknown[] = [];
    runModelBenchmark([early, late, target], [{
      id: "test", label: "test", role: "baseline",
      fit(samples) { trainingIds.push(samples.map((s) => s.race.id)); return true; },
      predict: () => ({ distribution: [], tickets: ["1-2-3", "1-3-2"] }),
    }], { evalFrom: "2026-11-21", onPredictions: (race, p) => picks.push({ race: race.id, picks: p }) });
    expect(trainingIds).toEqual([["early"]]);
    expect(picks).toEqual([{ race: "target", picks: [{
      modelId: "test", tickets: ["1-2-3", "1-3-2"], stakePerTicket: 100, skipped: false,
    }] }]);
  });
});
