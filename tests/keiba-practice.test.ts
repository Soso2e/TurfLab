import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  assignChronologicalSplits,
  computeRate,
  computeRoi,
  isLowSample,
} from "../packages/shared/src/practice-core";
import {
  assessKeibaRaceDataCompleteness,
  buildKeibaPreRaceInfo,
  computeKeibaPaceProfile,
  computeKeibaSameDayTendency,
  estimateRunningStyleFromCorners,
  evaluateKeibaPractice,
  evaluateKeibaTendencyAlignment,
  fillPopularityFromWinOdds,
  isKeibaFinalRace,
  isKeibaTrainingExcluded,
  matchesKeibaPracticeFilter,
  parseCornerOrder,
  parseKeibaPracticeCheckRequest,
  type KeibaPracticeHorseRecord,
  type KeibaPracticeRaceRecord,
  type KeibaPracticeStatsResponse,
} from "../packages/shared/src/keiba-practice";
import { KeibaPracticeStore } from "../workers/api/src/keiba-practice";
import {
  collectNarOddsLine,
  parseCornerPositions,
  type ArchiveOddsIndex,
} from "../scripts/keiba-practice-import";
import { buildKeibaPracticeRecordFromScraped } from "../scripts/keiba-practice-scrape";

function fakeDoState(): DurableObjectState {
  const database = new DatabaseSync(":memory:");
  return {
    storage: {
      sql: {
        exec: (sql: string, ...bind: (string | number | null)[]) => {
          const statement = database.prepare(sql);
          const read = sql.trimStart().startsWith("SELECT");
          if (!read) statement.run(...bind);
          const rows = read ? statement.all(...bind) : [];
          return {
            toArray: () => rows,
            one: () => rows[0],
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          };
        },
      },
    },
  } as unknown as DurableObjectState;
}

function makeHorses(count: number, top3Order: [number, number, number]): KeibaPracticeHorseRecord[] {
  const horses: KeibaPracticeHorseRecord[] = [];
  for (let i = 1; i <= count; i++) {
    const finishIdx = top3Order.indexOf(i);
    const finishPosition = finishIdx >= 0 ? finishIdx + 1 : i + 3;
    horses.push({
      horseNumber: i,
      drawNumber: Math.min(8, Math.ceil(i / 2)),
      horseName: `テストホース${i}`,
      sex: "牡",
      age: 4,
      jockey: `騎手${i}`,
      weightKg: 56,
      trainer: `調教師${i}`,
      bodyWeightKg: 470 + i,
      bodyWeightChangeKg: i % 2 === 0 ? 2 : -2,
      totalRecord: "1-2-1-5",
      trackRecord: "1-1-0-2",
      distanceRecord: "0-1-1-1",
      bestTime: "1:31.2",
      estimatedRunningStyle: i <= 2 ? "逃げ" : i <= 5 ? "先行" : "差し",
      priorRuns: [
        {
          date: "2026-07-01",
          track: "園田",
          distanceM: 1400,
          surface: "ダート",
          fieldSize: count,
          finish: finishPosition,
          corners: [i, i],
          last3f: 39.5,
        },
      ],
      finishPosition,
      finishTime: "1:31.5",
      margin: "1/2",
      last3f: 39.2,
      popularity: i, // 1番人気=1番, 2番人気=2番...
      winOdds: 2.0 + i * 1.5,
    });
  }
  return horses;
}

function makeRace(overrides: Partial<KeibaPracticeRaceRecord> = {}): KeibaPracticeRaceRecord {
  const date = overrides.date ?? "2026-08-01";
  const track = overrides.track ?? "園田";
  const raceNumber = overrides.raceNumber ?? 11;
  const fieldSize = overrides.fieldSize ?? 12;
  const top3: [number, number, number] = overrides.officialResult?.top3 ?? [1, 3, 6];
  const sorted = [...top3].sort((a, b) => a - b).join("-");
  return {
    raceId: overrides.raceId ?? `${date}-${track}-${raceNumber}`,
    date,
    track,
    raceNumber,
    raceName: overrides.raceName ?? "練習特別",
    raceClass: "B1",
    scheduledStartAt: `${date}T16:00:00+09:00`,
    surface: "ダート",
    turn: "右",
    distanceM: overrides.distanceM ?? 1400,
    fieldSize,
    weather: overrides.weather ?? null,
    going: overrides.going ?? null,
    split: overrides.split ?? "train",
    horses: overrides.horses ?? makeHorses(fieldSize, top3),
    officialResult: overrides.officialResult ?? {
      top3,
      trioCombination: sorted,
      trioOdds: 18.5,
      trioPayoutPer100: 1850,
      winPayoutPer100: 250,
    },
  };
}

describe("practice-core", () => {
  it("splits items chronologically 70/15/15 keeping same-date items in the same split", () => {
    const items = [
      { id: "d1-1", date: "2026-06-01" },
      { id: "d1-2", date: "2026-06-01" },
      { id: "d2-1", date: "2026-06-02" },
      { id: "d2-2", date: "2026-06-02" },
      { id: "d3-1", date: "2026-06-03" },
      { id: "d3-2", date: "2026-06-03" },
      { id: "d4-1", date: "2026-06-04" },
      { id: "d4-2", date: "2026-06-04" },
      { id: "d5-1", date: "2026-06-05" },
      { id: "d5-2", date: "2026-06-05" },
    ];
    const splits = assignChronologicalSplits(items);
    expect(splits.get("d1-1")).toBe(splits.get("d1-2"));
    expect(splits.get("d4-1")).toBe(splits.get("d4-2"));
    expect(splits.get("d5-1")).toBe(splits.get("d5-2"));
    expect(splits.get("d1-1")).toBe("train");
    expect(splits.get("d5-1")).toBe("test");
  });

  it("computes rates, ROI, and low-sample threshold", () => {
    expect(computeRate(3, 10)).toBeCloseTo(0.3);
    expect(computeRate(1, 0)).toBeNull();
    expect(computeRoi(1800, 600)).toBeCloseTo(3.0);
    expect(computeRoi(0, 0)).toBeNull();
    expect(isLowSample(9)).toBe(true);
    expect(isLowSample(10)).toBe(false);
  });
});

describe("keiba-practice domain", () => {
  it("estimates running style from prior corners only", () => {
    expect(
      estimateRunningStyleFromCorners([
        { date: "2026-07-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 12, finish: 1, corners: [1, 1], last3f: 39 },
      ]),
    ).toBe("逃げ");
    expect(
      estimateRunningStyleFromCorners([
        { date: "2026-07-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 12, finish: 4, corners: [11, 10], last3f: 38 },
      ]),
    ).toBe("追込");
    expect(estimateRunningStyleFromCorners([])).toBe("不明");
  });

  it("strips post-race results and odds from pre-race info by default", () => {
    const race = makeRace({ fieldSize: 14 });
    const pre = buildKeibaPreRaceInfo(race);
    expect(pre.horses).toHaveLength(14);
    expect(pre.oddsIncluded).toBe(false);
    expect("officialResult" in pre).toBe(false);
    const h0 = pre.horses[0] as unknown as Record<string, unknown>;
    expect(h0.finishPosition).toBeUndefined();
    expect(h0.winOdds).toBeUndefined();
    expect(h0.popularity).toBeUndefined();

    const preWithOdds = buildKeibaPreRaceInfo(race, { includeOdds: true });
    expect(preWithOdds.oddsIncluded).toBe(true);
    expect(preWithOdds.horses[0].winOdds).toBeDefined();
  });

  it("validates axis 1 + partners 4 fixed selection", () => {
    expect(() =>
      parseKeibaPracticeCheckRequest({
        raceId: "r1",
        predictor: "soso",
        axis: 1,
        partners: [2, 3, 4], // 3頭はNG
        classifications: {},
        excludeReasons: {},
        confidence: 3,
      }),
    ).toThrow();

    expect(() =>
      parseKeibaPracticeCheckRequest({
        raceId: "r1",
        predictor: "soso",
        axis: 1,
        partners: [1, 2, 3, 4], // 軸と重複はNG
        classifications: {},
        excludeReasons: {},
        confidence: 3,
      }),
    ).toThrow();
  });

  it("evaluates hit, partner capture, miss tags, and baselines", () => {
    const race = makeRace({
      fieldSize: 10,
      officialResult: {
        top3: [2, 6, 8],
        trioCombination: "2-6-8",
        trioOdds: 42.0,
        trioPayoutPer100: 4200,
        winPayoutPer100: 500,
      },
    });
    // 軸2は3着内成功、相手[1,3,4,6]で6のみ捕捉(8が除外馬で来た)
    const req = parseKeibaPracticeCheckRequest({
      raceId: race.raceId,
      predictor: "soso",
      axis: 2,
      partners: [1, 3, 4, 6],
      classifications: { 8: "exclude" },
      excludeReasons: { 8: ["poor_recent_form"] },
      confidence: 4,
    });
    const res = evaluateKeibaPractice(race, req, { isFirstAttempt: true });
    expect(res.evaluation.axisInTop3).toBe(true);
    expect(res.evaluation.partnersInTop3Count).toBe(1);
    expect(res.evaluation.partnersCapturedTop2).toBe(false);
    expect(res.evaluation.excludedInTop3).toEqual([8]);
    expect(res.missReasonTags.map((t) => t.code)).toContain("partner_missed");
    expect(res.missReasonTags.map((t) => t.code)).toContain("excluded_came");
    expect(res.baselines.length).toBe(2);
  });
});

describe("keiba practice API store", () => {
  it("excludes Nagoya, enforces unseen & immutable answers, and aggregates first-attempt stats", async () => {
    const store = new KeibaPracticeStore(fakeDoState());
    const rTrain = makeRace({
      raceId: "2026-08-01-園田-11",
      date: "2026-08-01",
      track: "園田",
      split: "train",
      officialResult: {
        top3: [1, 2, 3],
        trioCombination: "1-2-3",
        trioOdds: 12.0,
        trioPayoutPer100: 1200,
        winPayoutPer100: 200,
      },
    });
    const rVal = makeRace({
      raceId: "2026-10-10-高知-5",
      date: "2026-10-10",
      track: "高知",
      split: "val",
    });
    const rNagoya = {
      ...makeRace({ raceId: "2026-08-01-名古屋-1" }),
      track: "名古屋" as unknown as "園田",
    };

    const imp = store.importRaces([rTrain, rVal, rNagoya]);
    expect(imp.imported).toBe(2);
    expect(imp.skipped).toBe(1); // 名古屋はスキップ

    // meta
    const metaRes = await store.route(new Request("http://localhost/api/keiba/practice/meta"));
    const meta = (await metaRes.json()) as { totalRaces: number; tracks: { name: string; count: number }[] };
    expect(meta.totalRaces).toBe(2);

    // random (default split=train)
    const randRes = await store.route(
      new Request("http://localhost/api/keiba/practice/random?predictor=soso"),
    );
    expect(randRes.status).toBe(200);
    const randData = (await randRes.json()) as { race: { raceId: string } };
    expect(randData.race.raceId).toBe("2026-08-01-園田-11");

    // check (1st attempt -> 200)
    const checkRes = await store.route(
      new Request("http://localhost/api/keiba/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-08-01-園田-11",
          predictor: "soso",
          axis: 1,
          partners: [2, 3, 4, 5],
          classifications: { 10: "exclude" },
          excludeReasons: { 10: ["pace_disadvantage"] },
          confidence: 5,
        }),
      }),
    );
    expect(checkRes.status).toBe(200);
    const checkData = (await checkRes.json()) as { evaluation: { isHit: boolean; payoutYen: number } };
    expect(checkData.evaluation.isHit).toBe(true);
    expect(checkData.evaluation.payoutYen).toBe(1200);

    // 2nd attempt on same (raceId, predictor) -> 409 Conflict (immutable)
    const dupRes = await store.route(
      new Request("http://localhost/api/keiba/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-08-01-園田-11",
          predictor: "soso",
          axis: 2,
          partners: [1, 3, 4, 5],
          classifications: {},
          excludeReasons: {},
          confidence: 3,
        }),
      }),
    );
    expect(dupRes.status).toBe(409);

    // random unseenOnly=true -> no remaining train race for soso
    const emptyRand = await store.route(
      new Request("http://localhost/api/keiba/practice/random?predictor=soso"),
    );
    expect(emptyRand.status).toBe(404);

    // stats
    const statsRes = await store.route(
      new Request("http://localhost/api/keiba/practice/stats?predictor=soso"),
    );
    const stats = (await statsRes.json()) as KeibaPracticeStatsResponse;
    expect(stats.overall.n).toBe(1);
    expect(stats.overall.axisTop3Rate).toBe(1);
    expect(stats.overall.partnerCaptureRate).toBe(1);
    expect(stats.overall.lowSample).toBe(true);
    expect(stats.baselines.length).toBe(2);
    expect(stats.baselines[0].n).toBe(1);
  });
});

describe("keiba-practice-import", () => {
  it("parses NAR corner passing order strings including ties, commas, and equals", () => {
    const map = parseCornerPositions("10-1-8-(4,9)-(5,11)");
    expect(map.get(10)).toBe(1);
    expect(map.get(1)).toBe(2);
    expect(map.get(8)).toBe(3);
    expect(map.get(4)).toBe(4);
    expect(map.get(9)).toBe(4);
    expect(map.get(5)).toBe(6);
    expect(map.get(11)).toBe(6);

    const commaEq = parseCornerPositions("(2,4,6),1,7,(5,10),3,9=8");
    expect(commaEq.get(2)).toBe(1);
    expect(commaEq.get(4)).toBe(1);
    expect(commaEq.get(6)).toBe(1);
    expect(commaEq.get(1)).toBe(4);
    expect(commaEq.get(7)).toBe(5);
    expect(commaEq.get(5)).toBe(6);
    expect(commaEq.get(10)).toBe(6);
    expect(commaEq.get(3)).toBe(8);
    expect(commaEq.get(9)).toBe(9);
    expect(commaEq.get(8)).toBe(10);
  });

  it("collects win and winning trio odds from NAR odds CSV lines", () => {
    const targetCombos = new Map<string, string>([["2026-08-01|園田|11", "1-3-6"]]);
    const index: ArchiveOddsIndex = {
      winOddsByRace: new Map(),
      trioOddsByRace: new Map(),
    };
    collectNarOddsLine("園田,20260801,11,単勝,1,,,3.4,,1", targetCombos, index);
    collectNarOddsLine("園田,20260801,11,３連複,1,3,6,24.5,,5", targetCombos, index);
    collectNarOddsLine("園田,20260801,11,３連複,1,2,3,10.0,,1", targetCombos, index);
    collectNarOddsLine("帯広ば,20260801,11,３連複,1,3,6,99.9,,10", targetCombos, index);

    expect(index.winOddsByRace.get("2026-08-01|園田|11")?.get(1)).toBe(3.4);
    expect(index.trioOddsByRace.get("2026-08-01|園田|11")).toBe(24.5);
  });
});

describe("keiba-practice completeness & payout backfill", () => {
  it("assesses data completeness and excludes incomplete/maiden races by default in random", async () => {
    const noPriorHorses = makeHorses(8, [1, 2, 3]).map((h) => ({
      ...h,
      priorRuns: [],
      estimatedRunningStyle: "不明" as const,
    }));
    const rNoPrior = makeRace({
      raceId: "2026-06-01-園田-1",
      date: "2026-06-01",
      raceName: "Ｃ３二",
      fieldSize: 8,
      horses: noPriorHorses,
    });
    const rMaiden = makeRace({
      raceId: "2026-07-05-園田-2",
      date: "2026-07-05",
      raceName: "２歳新馬",
      fieldSize: 8,
    });
    const rComplete = makeRace({
      raceId: "2026-08-01-園田-11",
      date: "2026-08-01",
      raceName: "Ｂ１特別",
      fieldSize: 8,
    });

    expect(assessKeibaRaceDataCompleteness(rNoPrior).sufficient).toBe(false);
    expect(assessKeibaRaceDataCompleteness(rNoPrior).level).toBe("minimal");
    expect(assessKeibaRaceDataCompleteness(rMaiden).sufficient).toBe(false);
    expect(assessKeibaRaceDataCompleteness(rMaiden).isMaidenOrNewcomer).toBe(true);
    expect(assessKeibaRaceDataCompleteness(rComplete).sufficient).toBe(true);
    expect(buildKeibaPreRaceInfo(rComplete).dataCompleteness.level).toBe("full");

    const store = new KeibaPracticeStore(fakeDoState());
    store.importRaces([rNoPrior, rMaiden, rComplete]);

    // デフォルトでは rComplete のみが出題される
    const randRes = await store.route(
      new Request("http://localhost/api/keiba/practice/random?predictor=soso"),
    );
    expect(randRes.status).toBe(200);
    const randData = (await randRes.json()) as {
      race: { raceId: string; dataCompleteness: { sufficient: boolean } };
      poolCount: number;
    };
    expect(randData.race.raceId).toBe("2026-08-01-園田-11");
    expect(randData.poolCount).toBe(1);
    expect(randData.race.dataCompleteness.sufficient).toBe(true);

    // 2026-06 だけを指定すると除外により404、includeIncomplete=true で取得可能
    const juneEmpty = await store.route(
      new Request("http://localhost/api/keiba/practice/random?predictor=soso&from=2026-06-01&to=2026-06-30"),
    );
    expect(juneEmpty.status).toBe(404);

    const juneIncluded = await store.route(
      new Request(
        "http://localhost/api/keiba/practice/random?predictor=soso&from=2026-06-01&to=2026-06-30&includeIncomplete=true",
      ),
    );
    expect(juneIncluded.status).toBe(200);
    const juneData = (await juneIncluded.json()) as {
      race: { raceId: string; dataCompleteness: { sufficient: boolean; level: string } };
    };
    expect(juneData.race.raceId).toBe("2026-06-01-園田-1");
    expect(juneData.race.dataCompleteness.sufficient).toBe(false);
    expect(juneData.race.dataCompleteness.level).toBe("minimal");
  });

  it("backfills payouts and ROI into existing history records when races are re-imported", async () => {
    const store = new KeibaPracticeStore(fakeDoState());
    const rWithoutPayout = makeRace({
      raceId: "2026-08-01-園田-11",
      officialResult: {
        top3: [1, 2, 3],
        trioCombination: "1-2-3",
        trioOdds: null,
        trioPayoutPer100: null,
        winPayoutPer100: null,
      },
    });
    store.importRaces([rWithoutPayout]);

    const checkRes = await store.route(
      new Request("http://localhost/api/keiba/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-08-01-園田-11",
          predictor: "poire_chat",
          axis: 1,
          partners: [2, 3, 4, 5],
          classifications: {},
          excludeReasons: {},
          confidence: 4,
        }),
      }),
    );
    expect(checkRes.status).toBe(200);
    const checkBefore = (await checkRes.json()) as {
      evaluation: { isHit: boolean; payoutYen: number };
    };
    expect(checkBefore.evaluation.isHit).toBe(true);
    expect(checkBefore.evaluation.payoutYen).toBe(0);

    // 払戻データありで再インポート -> 既存履歴も自動更新
    const rWithPayout = makeRace({
      raceId: "2026-08-01-園田-11",
      officialResult: {
        top3: [1, 2, 3],
        trioCombination: "1-2-3",
        trioOdds: 24.0,
        trioPayoutPer100: 2400,
        winPayoutPer100: 310,
      },
    });
    const reimport = store.importRaces([rWithPayout]);
    expect(reimport.historyUpdated).toBe(1);

    const statsRes = await store.route(
      new Request("http://localhost/api/keiba/practice/stats?predictor=poire_chat"),
    );
    const stats = (await statsRes.json()) as KeibaPracticeStatsResponse;
    expect(stats.overall.totalStakeYen).toBe(600);
    expect(stats.overall.totalPayoutYen).toBe(2400);
    expect(stats.overall.roi).toBeCloseTo(4.0);

    // 確定済みレースを再checkすると lockedResult にも反映済みであること
    const lockedRes = await store.route(
      new Request("http://localhost/api/keiba/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-08-01-園田-11",
          predictor: "poire_chat",
          axis: 1,
          partners: [2, 3, 4, 5],
          classifications: {},
          excludeReasons: {},
          confidence: 4,
        }),
      }),
    );
    expect(lockedRes.status).toBe(409);
    const lockedJson = (await lockedRes.json()) as {
      lockedResult: {
        officialResult: { trioPayoutPer100: number | null };
        evaluation: { payoutYen: number; roi: number | null };
      };
    };
    expect(lockedJson.lockedResult.officialResult.trioPayoutPer100).toBe(2400);
    expect(lockedJson.lockedResult.evaluation.payoutYen).toBe(2400);
    expect(lockedJson.lockedResult.evaluation.roi).toBeCloseTo(4.0);
  });

  it("展開予想材料(paceProfile)をリークなしで算出し、天候・馬場を出題情報に含める", () => {
    const baseHorses = makeHorses(6, [1, 2, 3]);
    const overrides: Record<number, Partial<KeibaPracticeHorseRecord>> = {
      1: {
        estimatedRunningStyle: "逃げ",
        priorRuns: [{ date: "2026-06-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 10, finish: 1, corners: [1, 1, 1, 1], last3f: 39.5 }],
      },
      2: {
        estimatedRunningStyle: "逃げ",
        priorRuns: [{ date: "2026-06-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 10, finish: 2, corners: [2, 2, 2, 2], last3f: 40.0 }],
      },
      3: {
        estimatedRunningStyle: "逃げ",
        priorRuns: [{ date: "2026-06-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 10, finish: 3, corners: [1, 2, 3, 3], last3f: 40.2 }],
      },
      4: {
        estimatedRunningStyle: "先行",
        priorRuns: [{ date: "2026-06-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 10, finish: 4, corners: [4, 4, 4, 4], last3f: 39.8 }],
      },
      5: {
        estimatedRunningStyle: "差し",
        priorRuns: [{ date: "2026-06-01", track: "園田", distanceM: 1400, surface: "ダート", fieldSize: 10, finish: 5, corners: [7, 7, 6, 5], last3f: 38.9 }],
      },
      6: { estimatedRunningStyle: "不明", priorRuns: [] },
    };
    const race = makeRace({
      weather: "晴",
      going: "稍重",
      horses: baseHorses.map((h) => ({ ...h, ...(overrides[h.horseNumber] ?? {}) })),
    });
    const pre = buildKeibaPreRaceInfo(race);
    expect(pre.weather).toBe("晴");
    expect(pre.going).toBe("稍重");
    expect(pre.paceProfile).toEqual({
      frontRunnerCount: 3,
      stalkerCount: 1,
      closerCount: 1,
      unknownStyleCount: 1,
      earlyPaceIndex: expect.any(Number),
      projectedPace: "ハイ",
    });
    expect(pre.paceProfile.earlyPaceIndex!).toBeGreaterThan(60);

    // 過去走データが空のときは不明・nullで落ちない
    const emptyPace = computeKeibaPaceProfile([
      { estimatedRunningStyle: "不明", priorRuns: [] },
      { estimatedRunningStyle: "不明", priorRuns: [] },
    ]);
    expect(emptyPace).toEqual({
      frontRunnerCount: 0,
      stalkerCount: 0,
      closerCount: 0,
      unknownStyleCount: 2,
      earlyPaceIndex: null,
      projectedPace: "不明",
    });
  });

  it("fillPopularityFromWinOdds は人気未設定時に単勝オッズから補完し、既存人気は上書きしない", () => {
    const horses = [
      { popularity: null as number | null, winOdds: 5.5 },
      { popularity: null as number | null, winOdds: 2.1 },
      { popularity: null as number | null, winOdds: 2.1 },
      { popularity: null as number | null, winOdds: null },
    ];
    fillPopularityFromWinOdds(horses);
    expect(horses.map((h) => h.popularity)).toEqual([3, 1, 1, null]);

    const existing = [
      { popularity: 2 as number | null, winOdds: 1.5 },
      { popularity: 1 as number | null, winOdds: 3.0 },
    ];
    fillPopularityFromWinOdds(existing);
    expect(existing.map((h) => h.popularity)).toEqual([2, 1]);
  });

  it("buildKeibaPracticeRecordFromScraped は対象3場のみ構築し、名古屋や同着を除外する", () => {
    const baseSummary = {
      babaCode: "27",
      trackName: "園田",
      dateIso: "2026-12-18",
      race_no: 1,
      race_name: "C3テスト",
      race_class: "C3",
      scheduled_start_at_jst: "2026-12-18T10:40:00+09:00",
      course_text: "右1400m",
      weather: "晴",
      going: "良",
      field_size: 5,
      has_result: true,
      mark_url: null,
      deba_url: null,
    };
    const runners = [1, 2, 3, 4, 5].map((n) => ({
      position: String(n),
      bracket: n,
      horse_number: n,
      horse_name: `馬${n}`,
      jockey: `騎手${n}`,
      weight_kg: 55,
      time: `1:30.${n}`,
      popularity: n,
      win_odds: n * 2.1,
    }));
    const officialResult = {
      finish_order_json: [[1], [2], [3], [4], [5]],
      entry_status_json: {},
      payouts: [
        { ticket_type: "win", selections_json: [1], payout_per_100_yen: 210, refund_rule_json: null },
        { ticket_type: "trio", selections_json: [1, 2, 3], payout_per_100_yen: 1450, refund_rule_json: null },
      ],
      pace_observation: { laps_s: [], corners: [] },
    };

    const rec = buildKeibaPracticeRecordFromScraped({
      summary: baseSummary,
      deba: null,
      runners,
      officialResult,
    });
    expect(rec).not.toBeNull();
    expect(rec!.weather).toBe("晴");
    expect(rec!.going).toBe("良");
    expect(rec!.distanceM).toBe(1400);
    expect(rec!.officialResult.trioPayoutPer100).toBe(1450);
    expect(rec!.officialResult.winPayoutPer100).toBe(210);

    // 名古屋は除外
    const nagoya = buildKeibaPracticeRecordFromScraped({
      summary: { ...baseSummary, babaCode: "24", trackName: "名古屋" },
      deba: null,
      runners,
      officialResult,
    });
    expect(nagoya).toBeNull();
  });

  it("通過順(corners)をパース・保持し、出題前情報からはリーク除外する", () => {
    expect(parseCornerOrder("1-1-2-2")).toEqual([1, 1, 2, 2]);
    expect(parseCornerOrder("１０−９−８−６")).toEqual([10, 9, 8, 6]);
    expect(parseCornerOrder(null)).toEqual([]);

    const rec = makeRace({
      horses: makeHorses(8, [1, 2, 3]).map((h, i) => ({
        ...h,
        corners: [i + 1, i + 1, i + 1, i + 1],
      })),
    });
    const pre = buildKeibaPreRaceInfo(rec);
    for (const h of pre.horses) {
      expect("corners" in h).toBe(false);
    }

    const res = evaluateKeibaPractice(
      rec,
      parseKeibaPracticeCheckRequest({
        raceId: rec.raceId,
        axis: 1,
        partners: [2, 3, 4, 5],
      }),
      { isFirstAttempt: true },
    );
    expect(res.officialResult.finishes[0].corners).toEqual([1, 1, 1, 1]);
  });

  it("ファイナル別枠フラグと三連複11000円超え学習除外フラグを判定・フィルタする", () => {
    expect(isKeibaFinalRace("一発逆転ファイナルレース", "C3")).toBe(true);
    expect(isKeibaFinalRace("C2一般", "C2")).toBe(false);

    const normalRace = makeRace({
      raceId: "2026-11-15-高知-11",
      track: "高知",
      raceNumber: 11,
      raceName: "桂浜特別",
      officialResult: {
        top3: [1, 2, 3],
        trioCombination: "1-2-3",
        trioOdds: 110.0,
        trioPayoutPer100: 11000,
        winPayoutPer100: 300,
      },
    });
    const finalHighPayoutRace = makeRace({
      raceId: "2026-11-15-高知-12",
      track: "高知",
      raceNumber: 12,
      raceName: "一発逆転ファイナルレース",
      isFinalRace: true,
      excludeFromTraining: true,
      officialResult: {
        top3: [4, 5, 6],
        trioCombination: "4-5-6",
        trioOdds: 110.1,
        trioPayoutPer100: 11010,
        winPayoutPer100: 1200,
      },
    });

    expect(isKeibaTrainingExcluded(normalRace)).toBe(false);
    expect(isKeibaTrainingExcluded(finalHighPayoutRace)).toBe(true);

    expect(matchesKeibaPracticeFilter(normalRace, { finalRaceMode: "only" })).toBe(false);
    expect(matchesKeibaPracticeFilter(finalHighPayoutRace, { finalRaceMode: "only" })).toBe(true);
    expect(matchesKeibaPracticeFilter(finalHighPayoutRace, { finalRaceMode: "exclude" })).toBe(false);
    expect(matchesKeibaPracticeFilter(finalHighPayoutRace, { excludeTrainingExcluded: true })).toBe(false);
    expect(matchesKeibaPracticeFilter(normalRace, { excludeTrainingExcluded: true })).toBe(true);
  });

  it("本日の傾向算出と傾向整合記録をリークなしで評価し、Store集計に反映する", async () => {
    const store = new KeibaPracticeStore(fakeDoState());
    const prior1 = makeRace({
      raceId: "2026-11-15-高知-1",
      date: "2026-11-15",
      track: "高知",
      raceNumber: 1,
      raceName: "C3-1",
      horses: makeHorses(8, [1, 2, 3]).map((h, i) => ({
        ...h,
        corners: [i + 1, i + 1, i + 1, i + 1],
      })),
    });
    const prior2 = makeRace({
      raceId: "2026-11-15-高知-2",
      date: "2026-11-15",
      track: "高知",
      raceNumber: 2,
      raceName: "C3-2",
      horses: makeHorses(8, [1, 2, 3]).map((h, i) => ({
        ...h,
        corners: [i + 1, i + 1, i + 1, i + 1],
      })),
    });
    const target = makeRace({
      raceId: "2026-11-15-高知-3",
      date: "2026-11-15",
      track: "高知",
      raceNumber: 3,
      raceName: "一発逆転ファイナルレース",
      isFinalRace: true,
      horses: makeHorses(8, [1, 2, 3]).map((h, i) => ({
        ...h,
        corners: [i + 1, i + 1, i + 1, i + 1],
      })),
      officialResult: {
        top3: [1, 2, 3],
        trioCombination: "1-2-3",
        trioOdds: 15.0,
        trioPayoutPer100: 1500,
        winPayoutPer100: 250,
      },
    });
    const highPayout = makeRace({
      raceId: "2026-11-15-高知-4",
      date: "2026-11-15",
      track: "高知",
      raceNumber: 4,
      raceName: "波乱特別",
      excludeFromTraining: true,
      officialResult: {
        top3: [6, 7, 8],
        trioCombination: "6-7-8",
        trioOdds: 150.0,
        trioPayoutPer100: 15000,
        winPayoutPer100: 2000,
      },
    });

    store.importRaces([prior1, prior2, target, highPayout]);

    const tendency = computeKeibaSameDayTendency([prior1, prior2]);
    expect(tendency.bias).toBe("front");
    const align = evaluateKeibaTendencyAlignment(target, tendency, 1, { userTendencyRead: "front" });
    expect(align.alignment).toBe("aligned");
    expect(align.axisAligned).toBe(true);

    // 学習除外(15000円)はデフォルトで出題されない & finalRaceMode=only で3Rが引ける
    const randRes = await store.route(
      new Request("http://localhost/api/keiba/practice/random?split=all&finalRaceMode=only"),
    );
    expect(randRes.status).toBe(200);
    const randBody = (await randRes.json()) as {
      race: { raceId: string; isFinalRace: boolean; sameDayTendency: { bias: string } };
      poolCount: number;
    };
    expect(randBody.race.raceId).toBe("2026-11-15-高知-3");
    expect(randBody.race.isFinalRace).toBe(true);
    expect(randBody.race.sameDayTendency.bias).toBe("front");
    expect(randBody.poolCount).toBe(1);

    // check 実行で傾向整合記録が保存され、stats に集計される
    const checkRes = await store.route(
      new Request("http://localhost/api/keiba/practice/check", {
        method: "POST",
        body: JSON.stringify({
          raceId: "2026-11-15-高知-3",
          predictor: "soso",
          axis: 1,
          partners: [2, 3, 4, 5],
          tendencyRead: "front",
        }),
      }),
    );
    expect(checkRes.status).toBe(200);
    const checkBody = (await checkRes.json()) as {
      isFinalRace: boolean;
      excludeFromTraining: boolean;
      tendencyAlignment: { alignment: string; axisAligned: boolean };
    };
    expect(checkBody.isFinalRace).toBe(true);
    expect(checkBody.excludeFromTraining).toBe(false);
    expect(checkBody.tendencyAlignment.alignment).toBe("aligned");
    expect(checkBody.tendencyAlignment.axisAligned).toBe(true);

    const statsRes = await store.route(new Request("http://localhost/api/keiba/practice/stats?predictor=soso"));
    const statsBody = (await statsRes.json()) as KeibaPracticeStatsResponse;
    expect(statsBody.byFinalRace?.some((b) => b.key === "final" && b.n === 1)).toBe(true);
    expect(statsBody.byTendencyAlignment?.some((b) => b.key === "aligned" && b.n === 1)).toBe(true);
  });
});
