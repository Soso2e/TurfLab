import { describe, expect, it } from "vitest";
import { BOATS } from "../packages/shared/src/boatrace";
import { extractB13V2Features } from "../packages/shared/src/boatrace-b13-v2";
import { computeHydroGutsSignals, fitHydro, predictHydro } from "../packages/shared/src/boatrace-hydro";
import {
  convertBackfillToBoatRecord,
  getStandardBenchmarkModels,
  runModelBenchmark,
  type RawBackfillRace,
} from "../packages/shared/src/boatrace-model-benchmark";

function makeRace(
  id: string,
  date: string,
  order: [number, number, number],
  exEntries?: { boat: number; course: number; st: string; flying: boolean }[],
): RawBackfillRace {
  return {
    id,
    date,
    venue: "07",
    venueName: "蒲郡",
    number: 5,
    cutoff: `${date}T17:19:00+09:00`,
    racelist: BOATS.map((b) => ({ boat: b, name: `R${b}`, grade: "A1" })),
    beforeinfo: {
      entries:
        exEntries ??
        BOATS.map((b) => ({
          boat: b,
          course: b,
          st: b === 5 ? "F.09" : ".14",
          flying: b === 5,
        })),
      times: { "1": 6.80, "2": 6.90, "3": 6.93, "4": 6.88, "5": 6.87, "6": 6.88 },
      tilts: { "1": 0, "2": -0.5, "3": 0, "4": 0, "5": 0, "6": -0.5 },
    },
    result: {
      status: "official",
      courses: BOATS.map((b) => ({ boat: b, course: b, st: `.1${b}`, flying: false })),
      finishes: [
        { boat: order[0], position: 1 },
        { boat: order[1], position: 2 },
        { boat: order[2], position: 3 },
        ...BOATS.filter((b) => !order.includes(b)).map((b, idx) => ({ boat: b, position: 4 + idx })),
      ],
      refundBoats: [],
      payouts: { [order.join("-")]: 2500 },
    },
  };
}

describe("boatrace-hydro", () => {
  it("detects shallow exhibition F (F.01-.09) as guts signal and separates deep F (F.10+)", () => {
    const rec = convertBackfillToBoatRecord(
      makeRace("2026-12-07-07-5", "2026-12-07", [1, 5, 3], [
        { boat: 1, course: 1, st: "F.02", flying: true },
        { boat: 2, course: 2, st: ".04", flying: false },
        { boat: 3, course: 3, st: ".02", flying: false },
        { boat: 4, course: 4, st: ".00", flying: false },
        { boat: 5, course: 5, st: "F.09", flying: true },
        { boat: 6, course: 6, st: "F.12", flying: true },
      ]),
    );
    const feat = extractB13V2Features(rec);
    const guts = computeHydroGutsSignals(feat);

    // 1号艇・5号艇は浅〜中F (ガッツ)、5号艇は周囲より大きく踏み込んでいるため relativeGuts が1号艇より高い
    expect(guts[0].shallowF).toBe(1);
    expect(guts[4].shallowF).toBe(1);
    expect(guts[4].relativeGuts).toBeGreaterThan(guts[0].relativeGuts);
    expect(guts[4].gutsOuter).toBe(guts[4].relativeGuts);
    expect(guts[0].timeRank1).toBe(1);

    // 6号艇は深いF (F.12) なので shallowF=0, deepF=1
    expect(guts[5].shallowF).toBe(0);
    expect(guts[5].deepF).toBe(1);
  });

  it("separates slow exhibition ST (>=0.20) by racer grade (A1/A2 vs B1/B2)", () => {
    const race = makeRace("2026-12-07-24-7", "2026-12-07", [1, 4, 3], [
      { boat: 1, course: 1, st: "F.06", flying: true },
      { boat: 2, course: 2, st: ".22", flying: false },
      { boat: 3, course: 3, st: ".08", flying: false },
      { boat: 4, course: 4, st: ".24", flying: false },
      { boat: 5, course: 5, st: ".12", flying: false },
      { boat: 6, course: 6, st: ".38", flying: false },
    ]);
    race.racelist = [
      { boat: 1, name: "R1", grade: "A1" },
      { boat: 2, name: "R2", grade: "B2" },
      { boat: 3, name: "R3", grade: "B1" },
      { boat: 4, name: "R4", grade: "A2" },
      { boat: 5, name: "R5", grade: "B1" },
      { boat: 6, name: "R6", grade: "B1" },
    ];
    const rec = convertBackfillToBoatRecord(race);
    const feat = extractB13V2Features(rec);
    const guts = computeHydroGutsSignals(feat);

    // 4号艇 (A2, .24) -> slowStAGrade=1, slowStBGrade=0
    expect(guts[3].slowStAGrade).toBe(1);
    expect(guts[3].slowStBGrade).toBe(0);
    // 2号艇 (B2, .22) & 6号艇 (B1, .38) -> slowStAGrade=0, slowStBGrade=1
    expect(guts[1].slowStAGrade).toBe(0);
    expect(guts[1].slowStBGrade).toBe(1);
    expect(guts[5].slowStAGrade).toBe(0);
    expect(guts[5].slowStBGrade).toBe(1);
    // 1・3・5号艇 (< 0.20) -> どちらも 0
    expect(guts[0].slowStAGrade).toBe(0);
    expect(guts[0].slowStBGrade).toBe(0);
  });

  it("fits Hydro model and produces valid 120-combination trifecta distribution", () => {
    const r1 = convertBackfillToBoatRecord(makeRace("2026-12-05-07-5", "2026-12-05", [1, 5, 3]));
    const r2 = convertBackfillToBoatRecord(makeRace("2026-12-06-07-5", "2026-12-06", [1, 5, 2]));
    const samples = [r1, r2].map((race) => ({
      race,
      features: extractB13V2Features(race),
      order: race.result!.finishes.slice(0, 3).map((f) => f.boat),
    }));

    const model = fitHydro(samples);
    expect(model).not.toBeNull();
    const pred = predictHydro(model!, r1, extractB13V2Features(r1));
    expect(pred.distribution).toHaveLength(120);
    const totalProb = pred.distribution.reduce((s, d) => s + d.probability, 0);
    expect(totalProb).toBeCloseTo(1, 6);
  });

  it("registers Hydro in getStandardBenchmarkModels and runs benchmark cleanly", () => {
    const races = [
      convertBackfillToBoatRecord(makeRace("2026-12-05-07-5", "2026-12-05", [1, 5, 3])),
      convertBackfillToBoatRecord(makeRace("2026-12-06-07-5", "2026-12-06", [1, 5, 2])),
      convertBackfillToBoatRecord(makeRace("2026-12-07-07-5", "2026-12-07", [1, 5, 3])),
    ];
    const models = getStandardBenchmarkModels();
    expect(models.some((m) => m.id === "Hydro")).toBe(true);

    const report = runModelBenchmark(races, models, { evalFrom: "2026-12-07" });
    expect(report.overall.Hydro.evaluated).toBe(1);
    expect(report.overall.Hydro.settled).toBe(1);
  });
});
