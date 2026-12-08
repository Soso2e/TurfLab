import { describe, expect, it } from "vitest";
import { BOATS, type BoatRecord, type Grade } from "../packages/shared/src/boatrace";
import {
  buildSimRaceV2Index,
  choleskyDecompose,
  computeCausalVenueStats,
  DEFAULT_SIMV2_RICH_WEIGHTS,
  evaluateConvergenceProtocol,
  fitGenMc,
  fitStGenerativeModel,
  predictGenMc,
  predictSimRaceV2,
  RacerOnlineProfiler,
  runTriParadigmBenchmark,
  type ConvergenceProtocol,
  type RichBoatRace,
} from "../packages/shared/src/causal-research";
import { parseBeforeInfoWeather, parseKimarite } from "../workers/api/src/boatrace-official";

function makeSyntheticRace(
  dayIdx: number,
  raceNo: number,
  venue: string,
  winner: number,
  second: number,
  third: number,
  actualSts: number[],
  payout = 1200,
): RichBoatRace {
  const date = `2026-10-${String(10 + dayIdx).padStart(2, "0")}`;
  const id = `${date}-${venue}-${raceNo}`;
  const grades: Grade[] = ["A1", "A2", "B1", "B1", "B1", "B2"];
  const nwr = [7.1, 6.0, 5.5, 5.3, 4.7, 4.1];
  const ast = [0.13, 0.16, 0.17, 0.14, 0.18, 0.2];
  const times = [6.72, 6.77, 6.79, 6.75, 6.82, 6.85];
  const m2r = [45, 36, 34, 40, 30, 28];

  const baseRecord: BoatRecord = {
    id,
    date,
    venue,
    venueName: venue,
    number: raceNo,
    cutoff: `${date}T12:00:00+09:00`,
    program: { url: "https://example.com", fetchedAt: `${date}T11:50:00+09:00` },
    entries: BOATS.map((b, i) => ({ boat: b, name: `Racer_${b}`, grade_original: grades[i] })),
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
        st: `.${Math.round(actualSts[i] * 100)
          .toString()
          .padStart(2, "0")}`,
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
      racerId: `R${2000 + b}`,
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
      actualSts,
    },
  };
}

describe("generative-mc, sim-race-v2, tri-paradigm, and official weather/kimarite parsers", () => {
  it("computes accurate Cholesky decomposition of 6x6 correlated covariance", () => {
    const cov = [
      [1.0, 0.7, 0.6, 0.4, 0.3, 0.25],
      [0.7, 1.0, 0.7, 0.45, 0.35, 0.3],
      [0.6, 0.7, 1.0, 0.55, 0.45, 0.35],
      [0.4, 0.45, 0.55, 1.0, 0.68, 0.5],
      [0.3, 0.35, 0.45, 0.68, 1.0, 0.67],
      [0.25, 0.3, 0.35, 0.5, 0.67, 1.0],
    ];
    const L = choleskyDecompose(cov);
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        let sum = 0;
        for (let k = 0; k < 6; k++) sum += L[i][k] * L[j][k];
        expect(sum).toBeCloseTo(cov[i][j], 5);
      }
    }
  });

  it("trains GenMC & SimRace-v2 with normalized 120-trifecta outputs and zero target outcome leak", () => {
    const train: RichBoatRace[] = [];
    for (let d = 0; d < 8; d++) {
      train.push(makeSyntheticRace(d, 1, "24", 1, 2, 3, [0.11, 0.14, 0.15, 0.17, 0.18, 0.2], 950));
      train.push(makeSyntheticRace(d, 2, "24", 1, 3, 2, [0.12, 0.16, 0.14, 0.18, 0.19, 0.21], 1150));
      train.push(makeSyntheticRace(d, 3, "02", 4, 5, 1, [0.18, 0.19, 0.18, 0.1, 0.12, 0.15], 4500));
    }
    const profiler = new RacerOnlineProfiler();
    const samples = train.map((r) => {
      const online = profiler.snapshotForRace(r);
      profiler.ingestCompletedRace(r);
      return { race: r, online };
    });

    const stModel = fitStGenerativeModel(samples);
    expect(stModel.trainingCount).toBe(24);
    const genModel = fitGenMc(samples, "rich", { iters: 40 });
    expect(genModel).not.toBeNull();

    const targetA = makeSyntheticRace(9, 1, "24", 1, 2, 3, [0.11, 0.15, 0.16, 0.17, 0.18, 0.2], 900);
    const targetB = makeSyntheticRace(9, 1, "24", 6, 5, 4, [0.3, 0.29, 0.28, 0.1, 0.08, 0.05], 99000);
    targetB.outcome = null;

    const snap = profiler.snapshotForRace(targetA);
    const predA = predictGenMc(genModel!, targetA, snap, { nPairs: 16, seed: 777 });
    const predB = predictGenMc(genModel!, targetB, snap, { nPairs: 16, seed: 777 });
    expect(predA.distribution).toEqual(predB.distribution);

    const vals = Object.values(predA.distribution);
    expect(vals.length).toBe(120);
    expect(vals.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 5);
    expect(predA.stSensitivity).toBeGreaterThanOrEqual(0);

    const vStats = computeCausalVenueStats(train);
    const sim2Idx = buildSimRaceV2Index(train, vStats, "rich");
    const sim2A = predictSimRaceV2(sim2Idx, targetA, { k: 20 });
    const sim2B = predictSimRaceV2(sim2Idx, targetB, { k: 20 });
    expect(sim2A).toEqual(sim2B);
    expect(Object.values(sim2A).reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 5);
  });

  it("runs tri-paradigm expanding benchmark with failure decomposition", () => {
    const races: RichBoatRace[] = [];
    for (let d = 0; d < 9; d++) {
      races.push(makeSyntheticRace(d, 1, "24", 1, 2, 3, [0.11, 0.14, 0.15, 0.17, 0.18, 0.2], 950));
      races.push(makeSyntheticRace(d, 2, "02", 4, 5, 1, [0.19, 0.2, 0.18, 0.1, 0.12, 0.15], 4100));
    }
    const rep = runTriParadigmBenchmark(races, {
      mode: "rich",
      warmupDays: 5,
      splits: [{ label: "Tail", from: "2026-10-15", to: "2026-10-18" }],
    });
    expect(rep.evaluatedRaces).toBe(8);
    expect(rep.overall.length).toBe(11);
    expect(rep.failureDecomposition.overall.totalEvaluated).toBe(8);
  });

  it("parses official weather and kimarite HTML cleanly", () => {
    const weatherHtml = `
      <div class="weather1">
        <div class="weather1_bodyUnit is-direction"><span class="weather1_bodyUnitLabelData">23.0℃</span></div>
        <div class="weather1_bodyUnit is-weather"><span class="weather1_bodyUnitLabelTitle">曇り</span></div>
        <div class="weather1_bodyUnit is-wind"><span class="weather1_bodyUnitLabelData">6m</span></div>
        <div class="weather1_bodyUnit is-windDirection"><p class="weather1_bodyUnitImage is-wind5"></p></div>
        <div class="weather1_bodyUnit is-waterTemperature"><span class="weather1_bodyUnitLabelData">17.0℃</span></div>
        <div class="weather1_bodyUnit is-wave"><span class="weather1_bodyUnitLabelData">5cm</span></div>
      </div>`;
    const w = parseBeforeInfoWeather({ html: weatherHtml, evidence: { url: "https://example.com", fetchedAt: "2026-12-07T00:00:00Z" } });
    expect(w).toEqual({
      weather: "曇り",
      temperatureC: 23.0,
      windSpeedM: 6,
      windDirection: 5,
      waterTemperatureC: 17.0,
      waveCm: 5,
    });

    const resHtml = `<table><thead><tr><th>決まり手</th></tr></thead><tbody><tr><td>まくり差し</td></tr></tbody></table>`;
    const k = parseKimarite({ html: resHtml, evidence: { url: "https://example.com", fetchedAt: "2026-12-07T00:00:00Z" } });
    expect(k).toBe("まくり差し");
  });

  it("evaluates convergence protocol strictly on dates >= evaluationStartDate", () => {
    const races: RichBoatRace[] = [];
    for (let d = 0; d < 8; d++) {
      races.push(makeSyntheticRace(d, 1, "24", 1, 2, 3, [0.11, 0.14, 0.15, 0.17, 0.18, 0.2], 950));
      races.push(makeSyntheticRace(d, 2, "02", 4, 5, 1, [0.19, 0.2, 0.18, 0.1, 0.12, 0.15], 4100));
    }
    const baseProto: ConvergenceProtocol = {
      protocolVersion: "tri-consensus-prospective-v1",
      frozenCutoffDate: "2026-10-15",
      evaluationStartDate: "2026-10-16",
      maxDeadlineDate: "2027-03-31",
      primaryCandidate: "TriConsensus 3/3 (2/2)",
      selectionRules: {
        mode: "rich",
        simRaceV2FixedWeights: DEFAULT_SIMV2_RICH_WEIGHTS,
        highInMinVenueB1Rate: 0.58,
      },
      sampleTargets: {
        interimPurchasedRaces: 500,
        finalPurchasedRaces: 1500,
        minPurchasedRacesForFinalJudgment: 1000,
      },
      decisionCriteria: {
        adopt: { minPurchasedRaces: 1500, minRoiCiLow: 100, minRoiExMax: 100, minHalfSplitRoi: 100 },
        reject: {
          finalMinPurchasedRaces: 1500,
          finalFailIfRoiCiLowBelow: 100,
          interimEarlyStopMinPurchasedRaces: 500,
          interimEarlyStopMaxRoiCiHigh: 95,
          interimEarlyStopMaxRoiExMax: 85,
        },
      },
    };
    const rep = evaluateConvergenceProtocol(races, baseProto);
    expect(rep.warmupCount).toBe(12);
    expect(rep.evaluatedRaces).toBe(4);
    expect(rep.verdict).toBe("IN_PROGRESS");

    const waiting = evaluateConvergenceProtocol(races, {
      ...baseProto,
      frozenCutoffDate: "2026-12-08",
      evaluationStartDate: "2026-12-09",
    });
    expect(waiting.evaluatedRaces).toBe(0);
    expect(waiting.verdict).toBe("WAITING_FOR_DATA");
  });
});
