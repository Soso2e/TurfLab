import { describe, expect, it } from "vitest";
import { BOATS, type BoatRecord, type Grade } from "../packages/shared/src/boatrace";
import {
  blendDistributions,
  buildSimRaceIndex,
  computeCausalVenueStats,
  fitCausalPl,
  jensenShannonDivergence,
  predictCausalPl,
  predictSimRace,
  RacerOnlineProfiler,
  runCausalExpandingBenchmark,
  summarizeDistribution,
  top2OverlapCount,
  type RichBoatRace,
} from "../packages/shared/src/causal-research";

function makeSyntheticRace(
  dayIdx: number,
  raceNo: number,
  venue: string,
  winner: number,
  second: number,
  third: number,
  payout = 1200,
): RichBoatRace {
  const date = `2026-10-${String(10 + dayIdx).padStart(2, "0")}`;
  const id = `${date}-${venue}-${raceNo}`;
  const grades: Grade[] = ["A1", "A2", "B1", "B1", "B1", "B2"];
  const nwr = [7.2, 6.1, 5.4, 5.2, 4.8, 4.1];
  const ast = [0.13, 0.16, 0.17, 0.15, 0.18, 0.2];
  const times = [6.72, 6.77, 6.79, 6.76, 6.82, 6.85];
  const m2r = [44, 36, 34, 38, 30, 28];

  const baseRecord: BoatRecord = {
    id,
    date,
    venue,
    venueName: venue,
    number: raceNo,
    cutoff: `${date}T12:00:00+09:00`,
    program: { url: "https://example.com", fetchedAt: `${date}T11:50:00+09:00` },
    entries: BOATS.map((b, i) => ({
      boat: b,
      name: `Racer_${b}`,
      grade_original: grades[i],
    })),
    exhibition: {
      evidence: { url: "https://example.com", fetchedAt: `${date}T11:55:00+09:00` },
      entries: BOATS.map((b, i) => ({
        boat: b,
        course: b,
        st: i === 0 ? "F.03" : `.${14 + i}`,
        flying: i === 0,
      })),
      times: Object.fromEntries(BOATS.map((b, i) => [b, times[i]])),
      tilts: { 1: -0.5, 2: -0.5, 3: -0.5, 4: 0.5, 5: -0.5, 6: -0.5 },
    },
    result: {
      evidence: { url: "https://example.com", fetchedAt: `${date}T23:00:00+09:00` },
      status: "official",
      payouts: { [`${winner}-${second}-${third}`]: payout },
      refundBoats: [],
      courses: BOATS.map((b, i) => ({
        boat: b,
        course: b,
        st: `.${12 + i}`,
        flying: false,
      })),
      finishes: [
        { boat: winner, position: "1" },
        { boat: second, position: "2" },
        { boat: third, position: "3" },
      ],
    },
  };

  return {
    id,
    date,
    venue,
    venueName: venue,
    number: raceNo,
    cutoff: baseRecord.cutoff,
    hasRichRacelist: true,
    entries: BOATS.map((b, i) => ({
      boat: b,
      racerId: `R${1000 + b}`,
      name: `Racer_${b}`,
      grade: grades[i],
      flyingCount: b === 6 ? 1 : 0,
      lateCount: 0,
      avgSt: ast[i],
      nationalWinRate: nwr[i],
      national2Rate: nwr[i] * 6,
      national3Rate: nwr[i] * 9,
      localWinRate: nwr[i],
      local2Rate: nwr[i] * 6,
      local3Rate: nwr[i] * 9,
      motor2Rate: m2r[i],
      motor3Rate: m2r[i] + 15,
      boat2Rate: 34,
      boat3Rate: 50,
    })),
    exhibition: {
      courses: [1, 2, 3, 4, 5, 6],
      sts: [-0.03, 0.15, 0.16, 0.17, 0.18, 0.19],
      isF: [true, false, false, false, false, false],
      fDepth: [0.03, 0, 0, 0, 0, 0],
      times,
      tilts: [-0.5, -0.5, -0.5, 0.5, -0.5, -0.5],
      weights: [51.5, 52.0, 52.5, 51.0, 53.0, 52.0],
    },
    baseRecord,
    outcome: {
      order: [winner, second, third],
      payout,
      actualCourses: [1, 2, 3, 4, 5, 6],
      actualSts: [0.12, 0.15, 0.16, 0.14, 0.18, 0.2],
    },
  };
}

describe("causal-research models and leak prevention", () => {
  it("produces normalized 120-trifecta distributions for CausalPL (rich & base) and SimRace", () => {
    const train: RichBoatRace[] = [];
    for (let d = 0; d < 6; d++) {
      train.push(makeSyntheticRace(d, 1, "24", 1, 2, 3, 950));
      train.push(makeSyntheticRace(d, 2, "24", 1, 3, 2, 1100));
      train.push(makeSyntheticRace(d, 3, "02", 4, 5, 1, 4200));
    }
    const profiler = new RacerOnlineProfiler();
    const samples = train.map((r) => {
      const snap = profiler.snapshotForRace(r);
      profiler.ingestCompletedRace(r);
      return { race: r, online: snap };
    });

    for (const mode of ["rich", "base"] as const) {
      const model = fitCausalPl(samples, mode, { iters: 40 });
      expect(model).not.toBeNull();
      const target = makeSyntheticRace(7, 1, "24", 1, 2, 3, 1000);
      const dist = predictCausalPl(model!, target, profiler.snapshotForRace(target));
      const vals = Object.values(dist);
      expect(vals.length).toBe(120);
      expect(vals.every((v) => Number.isFinite(v) && v >= 0)).toBe(true);
      expect(vals.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);

      const vStats = computeCausalVenueStats(train);
      const simIdx = buildSimRaceIndex(train, vStats, mode);
      const simDist = predictSimRace(simIdx, target, { k: 10 });
      const simVals = Object.values(simDist);
      expect(simVals.length).toBe(120);
      expect(simVals.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);

      const ens = blendDistributions([
        { dist, weight: 0.75 },
        { dist: simDist, weight: 0.25 },
      ]);
      expect(Object.values(ens).reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);
      expect(jensenShannonDivergence(dist, simDist)).toBeGreaterThanOrEqual(0);
      const sum = summarizeDistribution(ens);
      expect(sum.top2HeadFixed[0].split("-")[0]).toBe(sum.top2HeadFixed[1].split("-")[0]);
      expect(top2OverlapCount(sum.top2HeadFixed, sum.top2HeadFixed)).toBe(2);
    }
  });

  it("is strictly invariant to outcome / payout mutations of the target race (zero data leak)", () => {
    const train: RichBoatRace[] = [];
    for (let d = 0; d < 5; d++) {
      train.push(makeSyntheticRace(d, 1, "24", 1, 2, 3, 950));
      train.push(makeSyntheticRace(d, 2, "02", 2, 1, 3, 2100));
    }
    const profiler = new RacerOnlineProfiler();
    const samples = train.map((r) => {
      const snap = profiler.snapshotForRace(r);
      profiler.ingestCompletedRace(r);
      return { race: r, online: snap };
    });
    const model = fitCausalPl(samples, "rich", { iters: 40 })!;
    const simIdx = buildSimRaceIndex(train, model.venueStats, "rich");

    const raceA = makeSyntheticRace(6, 1, "24", 1, 2, 3, 800);
    const raceB = makeSyntheticRace(6, 1, "24", 6, 5, 4, 99990);
    raceB.outcome = null;

    const snapA = profiler.snapshotForRace(raceA);
    const snapB = profiler.snapshotForRace(raceB);
    expect(predictCausalPl(model, raceA, snapA)).toEqual(predictCausalPl(model, raceB, snapB));
    expect(predictSimRace(simIdx, raceA)).toEqual(predictSimRace(simIdx, raceB));
  });

  it("runs expanding-window benchmark end-to-end without leaking same-day outcomes", () => {
    const races: RichBoatRace[] = [];
    for (let d = 0; d < 10; d++) {
      races.push(makeSyntheticRace(d, 1, "24", 1, 2, 3, 950));
      races.push(makeSyntheticRace(d, 2, "24", 1, 3, 2, 1250));
      races.push(makeSyntheticRace(d, 3, "02", 4, 5, 1, 3800));
    }
    const rep = runCausalExpandingBenchmark(races, {
      mode: "rich",
      warmupDays: 5,
      splits: [{ label: "Tail", from: "2026-10-15", to: "2026-10-19" }],
    });
    expect(rep.evaluatedRaces).toBe(15);
    expect(rep.overall.length).toBe(7);
    expect(rep.splits.length).toBe(1);
    for (const m of rep.overall) {
      expect(Number.isFinite(m.roi)).toBe(true);
      if (m.purchased > 0) {
        expect(m.logLoss).not.toBeNull();
      }
    }
  });
});
