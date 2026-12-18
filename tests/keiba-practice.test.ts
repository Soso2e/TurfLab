import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  assignChronologicalSplits,
  computeRate,
  computeRoi,
  isLowSample,
} from "../packages/shared/src/practice-core";
import {
  buildKeibaPreRaceInfo,
  estimateRunningStyleFromCorners,
  evaluateKeibaPractice,
  parseKeibaPracticeCheckRequest,
  type KeibaPracticeHorseRecord,
  type KeibaPracticeRaceRecord,
  type KeibaPracticeStatsResponse,
} from "../packages/shared/src/keiba-practice";
import { KeibaPracticeStore } from "../workers/api/src/keiba-practice";
import { parseCornerPositions } from "../scripts/keiba-practice-import";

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
  it("parses NAR corner passing order strings including ties in parentheses", () => {
    const map = parseCornerPositions("10-1-8-(4,9)-(5,11)");
    expect(map.get(10)).toBe(1);
    expect(map.get(1)).toBe(2);
    expect(map.get(8)).toBe(3);
    expect(map.get(4)).toBe(4);
    expect(map.get(9)).toBe(4);
    expect(map.get(5)).toBe(6);
    expect(map.get(11)).toBe(6);
  });
});
