import { describe, expect, it } from "vitest";
import {
  DEFAULT_BUILDER_WEIGHTS, evaluateBuilderBacktest, extractBuilderDay,
  generateBuilderTickets, scoreBuilderBoats, type BuilderWeights,
} from "../packages/shared/src/boatrace-model-builder";
import type { BoatRecord } from "../packages/shared/src/boatrace";
import type { ResearchDay } from "../packages/shared/src/boatrace-research-explorer";

function makeRecord(overrides: Partial<BoatRecord> = {}): BoatRecord {
  return {
    id: "2026-12-01-01-1",
    date: "2026-12-01",
    venue: "01",
    venueName: "桐生",
    number: 1,
    cutoff: "2026-12-01T02:00:00.000Z",
    program: { url: "https://example.com/p", fetchedAt: "2026-12-01T00:00:00.000Z" },
    entries: [
      { boat: 1, name: "A", grade_original: "A1" },
      { boat: 2, name: "B", grade_original: "B1" },
      { boat: 3, name: "C", grade_original: "B1" },
      { boat: 4, name: "D", grade_original: "B2" },
      { boat: 5, name: "E", grade_original: "B1" },
      { boat: 6, name: "F", grade_original: "B2" },
    ],
    exhibition: {
      evidence: { url: "https://example.com/ex", fetchedAt: "2026-12-01T01:45:00.000Z" },
      entries: [
        { boat: 1, course: 1, st: ".10", flying: false },
        { boat: 2, course: 2, st: ".15", flying: false },
        { boat: 3, course: 3, st: "F.05", flying: true },
        { boat: 4, course: 4, st: ".20", flying: false },
        { boat: 5, course: 5, st: ".22", flying: false },
        { boat: 6, course: 6, st: ".25", flying: false },
      ],
      times: { 1: 6.70, 2: 6.75, 3: 6.65, 4: 6.80, 5: 6.82, 6: 6.85 },
      tilts: { 1: -0.5, 2: -0.5, 3: 0.5, 4: -0.5, 5: -0.5, 6: -0.5 },
      weights: { 1: 52.0, 2: 53.0, 3: 50.0, 4: 54.0, 5: 55.0, 6: 56.0 },
    },
    result: {
      evidence: { url: "https://example.com/r", fetchedAt: "2026-12-01T02:15:00.000Z" },
      status: "official",
      payouts: { "1-2-3": 850 },
      refundBoats: [],
      courses: [],
      finishes: [],
    },
    ...overrides,
  };
}

const zeroWeights: BuilderWeights = {
  grade: 0, exTime: 0, exSt: 0, course: 0, soloF: 0, tilt: 0, weight: 0,
};

describe("boatrace-model-builder", () => {
  it("extracts normalized features including soloF, tilt, and weight, while blocking post-cutoff exhibition", () => {
    const preRace = makeRecord();
    const postRace = makeRecord({
      id: "2026-12-01-02-1",
      venue: "02",
      venueName: "戸田",
      exhibition: {
        ...makeRecord().exhibition!,
        evidence: { url: "https://example.com/ex2", fetchedAt: "2026-12-01T02:05:00.000Z" },
      },
    });
    const day: ResearchDay = {
      date: "2026-12-01",
      records: [preRace, postRace],
      shadowPredictions: [],
      grades: {},
      observations: [],
    };

    const extracted = extractBuilderDay(day);
    expect(extracted.races).toHaveLength(2);
    const r0 = extracted.races[0];
    expect(r0.hasPreCutoffExhibition).toBe(true);
    // 3号艇が単独F
    expect(r0.features.soloF).toEqual([0, 0, 1, 0, 0, 0]);
    // 3号艇が最速展示タイム(6.65)
    expect(r0.features.exTime[2]).toBeGreaterThan(r0.features.exTime[0]);
    // 3号艇が最軽量(50.0)なのでweight(+)が最大
    expect(r0.features.weight[2]).toBeGreaterThan(r0.features.weight[0]);
    // 3号艇のみチルト+0.5
    expect(r0.features.tilt[2]).toBeGreaterThan(0);

    // 締切後展示はゼロにマスクされる
    const r1 = extracted.races[1];
    expect(r1.hasPreCutoffExhibition).toBe(false);
    expect(r1.features.soloF).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r1.features.exTime).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r1.features.weight).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("does not award soloF when two or more boats have exhibition flying", () => {
    const base = makeRecord();
    base.exhibition!.entries[0].flying = true;
    base.exhibition!.entries[0].st = "F.01";
    const day: ResearchDay = { date: "2026-12-01", records: [base], shadowPredictions: [], grades: {}, observations: [] };
    const [race] = extractBuilderDay(day).races;
    expect(race.features.soloF).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("scores boats and generates 1-ticket, 2-ticket fixed-head, and 2-ticket split-head combinations", () => {
    const day: ResearchDay = { date: "2026-12-01", records: [makeRecord()], shadowPredictions: [], grades: {}, observations: [] };
    const [race] = extractBuilderDay(day).races;

    const ranking = scoreBuilderBoats(race, { ...zeroWeights, course: 100 });
    expect(ranking).toEqual([1, 2, 3, 4, 5, 6]);
    expect(generateBuilderTickets(ranking, 1, "fixed")).toEqual(["1-2-3"]);
    expect(generateBuilderTickets(ranking, 2, "fixed")).toEqual(["1-2-3", "1-3-2"]);
    expect(generateBuilderTickets(ranking, 2, "split")).toEqual(["1-2-3", "2-1-3"]);

    // 単独Fのみ重視すれば3号艇が1位になる
    const soloFRanking = scoreBuilderBoats(race, { ...zeroWeights, soloF: 100 });
    expect(soloFRanking[0]).toBe(3);
  });

  it("computes total, first/second half split, venue breakdown, refunds, and model agreement", () => {
    const r1 = makeRecord({
      id: "2026-12-01-01-1",
      date: "2026-12-01",
      venue: "01",
      venueName: "桐生",
      cutoff: "2026-12-01T02:00:00.000Z",
      result: {
        evidence: { url: "https://example.com/r1", fetchedAt: "2026-12-01T02:15:00.000Z" },
        status: "official",
        payouts: { "1-2-3": 600 },
        refundBoats: [],
        courses: [],
        finishes: [],
      },
    });
    const r2 = makeRecord({
      id: "2026-12-02-02-1",
      date: "2026-12-02",
      venue: "02",
      venueName: "戸田",
      cutoff: "2026-12-02T02:00:00.000Z",
      result: {
        evidence: { url: "https://example.com/r2", fetchedAt: "2026-12-02T02:15:00.000Z" },
        status: "official",
        payouts: { "4-5-6": 3000 },
        refundBoats: [2], // 2号艇返還: 1-2-3 と 1-3-2 は両方返還
        courses: [],
        finishes: [],
      },
    });
    const r3 = makeRecord({
      id: "2026-12-03-02-2",
      date: "2026-12-03",
      venue: "02",
      venueName: "戸田",
      cutoff: "2026-12-03T02:00:00.000Z",
      result: {
        evidence: { url: "https://example.com/r3", fetchedAt: "2026-12-03T02:15:00.000Z" },
        status: "official",
        payouts: { "1-3-2": 400 },
        refundBoats: [],
        courses: [],
        finishes: [],
      },
    });
    const r4 = makeRecord({
      id: "2026-12-04-01-2",
      date: "2026-12-04",
      venue: "01",
      venueName: "桐生",
      cutoff: "2026-12-04T02:00:00.000Z",
      result: {
        evidence: { url: "https://example.com/r4", fetchedAt: "2026-12-04T02:15:00.000Z" },
        status: "official",
        payouts: { "5-6-4": 9000 },
        refundBoats: [],
        courses: [],
        finishes: [],
      },
    });

    const races = [r1, r2, r3, r4].flatMap((rec) =>
      extractBuilderDay({
        date: rec.date,
        records: [rec],
        shadowPredictions: [
          {
            raceId: rec.id,
            frozenAt: "2026-12-01T00:00:00.000Z",
            cutoff: rec.cutoff!,
            inputs: { gradePoints: [4, 2, 2, 1, 2, 1] },
            predictions: {
              HydroEns: { version: "hydro-ens-v1", tickets: ["1-2-3", "1-3-2"] },
              B13v2: { version: "b13v2", tickets: ["1-3-2", "2-1-3"] },
            },
          },
        ],
        grades: {},
        observations: [],
      }).races,
    );

    const res = evaluateBuilderBacktest(races, {
      weights: { ...zeroWeights, course: 100 },
      ticketCount: 2,
      headMode: "fixed",
    });

    // 4R中 r2 は全返還なので n=3, refunded=1, hits=2 (r1, r3)
    expect(res.total.n).toBe(3);
    expect(res.total.refunded).toBe(1);
    expect(res.total.hits).toBe(2);
    expect(res.total.stake).toBe(800);
    // 600 + 200(返還) + 400 + 0 = 1200
    expect(res.total.returned).toBe(1200);
    expect(res.total.roi).toBeCloseTo(1.5, 5);

    // 前半(r1, r2) vs 後半(r3, r4)
    expect(res.firstHalf.from).toBe("2026-12-01");
    expect(res.firstHalf.to).toBe("2026-12-02");
    expect(res.secondHalf.from).toBe("2026-12-03");
    expect(res.secondHalf.to).toBe("2026-12-04");

    // 場別内訳
    expect(res.venues).toHaveLength(2);
    const kiryu = res.venues.find((v) => v.venue === "01")!;
    expect(kiryu.n).toBe(2);
    expect(kiryu.hits).toBe(1);

    // モデル一致率
    const hydro = res.agreements.find((a) => a.model === "HydroEns")!;
    expect(hydro.comparable).toBe(4);
    expect(hydro.exactFirstRate).toBe(1);
    expect(hydro.fullSetRate).toBe(1);

    const b13v2 = res.agreements.find((a) => a.model === "B13v2")!;
    expect(b13v2.exactFirstRate).toBe(0);
    expect(b13v2.anyOverlapRate).toBe(1);
    expect(b13v2.fullSetRate).toBe(0);

    // デフォルト重みでもクラッシュしないこと
    const defRes = evaluateBuilderBacktest(races, {
      weights: DEFAULT_BUILDER_WEIGHTS,
      ticketCount: 1,
      headMode: "fixed",
    });
    expect(defRes.total.stake).toBe(400);
  });
});
