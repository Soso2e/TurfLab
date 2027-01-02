import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  buildPracticePreRaceInfo,
  evaluatePracticeBets,
  normalizePracticeCombination,
  parsePracticeCheckRequest,
} from "../packages/shared/src/boatrace-practice";
import type { BoatRecord } from "../packages/shared/src/boatrace";
import {
  DEFAULT_CHALLENGE_BALANCE_YEN,
  addChallengeBet,
  applyChallengeBetSettlement,
  buildChallengeChartPoints,
  challengeRange,
  countChallengeRaces,
  createInitialBankroll,
  estimateChallengePayout,
  loadChallengeBankroll,
  monthsBefore,
  monthsBetween,
  parseChallengeBalanceInput,
  rankOdds,
  removeChallengeBet,
  resetBankroll,
  setBankrollBalance,
  startSeconds,
  summarizeChallengeBets,
  toggleChallengeBet,
  updateBankrollInitial,
  updateChallengeBetAmount,
} from "../packages/shared/src/boatrace-challenge";
import { BoatCollector } from "../workers/api/src/boatrace-collector";
import { parseAllResultPayouts } from "../workers/api/src/boatrace-official";

function fakeState() {
  const database = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  const state = {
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
      transactionSync: (fn: () => void) => {
        database.exec("BEGIN");
        try {
          fn();
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
      get: async (key: string) => structuredClone(kv.get(key)),
      put: async (key: string | Record<string, unknown>, value?: unknown) => {
        for (const [k, v] of Object.entries(
          typeof key === "string" ? { [key]: value } : key,
        )) {
          kv.set(k, structuredClone(v));
        }
      },
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
  } as unknown as DurableObjectState;
  return { state, database };
}

function makeSampleRecord(overrides?: Partial<BoatRecord>): BoatRecord {
  const date = "2026-12-08";
  return {
    id: `${date}-14-1`,
    date,
    venue: "14",
    venueName: "鳴門",
    number: 1,
    cutoff: `${date}T08:35:00+09:00`,
    program: { url: "https://example.com/program", fetchedAt: `${date}T00:00:00Z` },
    entries: [
      { boat: 1, name: "選手A", grade_original: "A1" },
      { boat: 2, name: "選手B", grade_original: "B1" },
      { boat: 3, name: "選手C", grade_original: "A2" },
      { boat: 4, name: "選手D", grade_original: "B1" },
      { boat: 5, name: "選手E", grade_original: "B1" },
      { boat: 6, name: "選手F", grade_original: "B2" },
    ],
    exhibition: {
      evidence: { url: "https://example.com/beforeinfo", fetchedAt: `${date}T08:20:00+09:00` },
      entries: [
        { boat: 1, course: 1, st: ".10", flying: false },
        { boat: 2, course: 2, st: ".15", flying: false },
        { boat: 3, course: 3, st: ".18", flying: false },
        { boat: 4, course: 4, st: ".20", flying: false },
        { boat: 5, course: 5, st: ".22", flying: false },
        { boat: 6, course: 6, st: ".25", flying: true },
      ],
      times: { 1: 6.72, 2: 6.78, 3: 6.80, 4: 6.85, 5: 6.88, 6: 6.91 },
      tilts: { 1: -0.5, 2: -0.5, 3: 0.0, 4: -0.5, 5: 0.0, 6: 0.5 },
      weather: {
        weather: "晴",
        temperatureC: 14,
        windSpeedM: 3,
        windDirection: 9,
        waterTemperatureC: 13,
        waveCm: 2,
      },
    },
    freeze: {
      version: "trifecta-two-v1",
      frozenAt: `${date}T08:33:00+09:00`,
      cutoff: `${date}T08:35:00+09:00`,
      program: { url: "https://example.com/program", fetchedAt: `${date}T00:00:00Z` },
      stakePerTicket: 100,
      entries: [
        { boat: 1, name: "選手A", grade_original: "A1", grade_adjusted: "A1", exhibitionF: false, exhibitionST: ".10", exhibitionCourse: 1, exhibitionSeconds: 6.72, exhibitionTilt: -0.5 },
        { boat: 2, name: "選手B", grade_original: "B1", grade_adjusted: "B1", exhibitionF: false, exhibitionST: ".15", exhibitionCourse: 2, exhibitionSeconds: 6.78, exhibitionTilt: -0.5 },
        { boat: 3, name: "選手C", grade_original: "A2", grade_adjusted: "A2", exhibitionF: false, exhibitionST: ".18", exhibitionCourse: 3, exhibitionSeconds: 6.80, exhibitionTilt: 0.0 },
        { boat: 4, name: "選手D", grade_original: "B1", grade_adjusted: "B1", exhibitionF: false, exhibitionST: ".20", exhibitionCourse: 4, exhibitionSeconds: 6.85, exhibitionTilt: -0.5 },
        { boat: 5, name: "選手E", grade_original: "B1", grade_adjusted: "B1", exhibitionF: false, exhibitionST: ".22", exhibitionCourse: 5, exhibitionSeconds: 6.88, exhibitionTilt: 0.0 },
        { boat: 6, name: "選手F", grade_original: "B2", grade_adjusted: "A2", exhibitionF: true, exhibitionST: "F.02", exhibitionCourse: 6, exhibitionSeconds: 6.91, exhibitionTilt: 0.5 },
      ],
      evidence: {
        exacta: { url: "https://example.com/odds2", fetchedAt: `${date}T08:33:00+09:00` },
        trifecta: { url: "https://example.com/odds3", fetchedAt: `${date}T08:33:00+09:00` },
        exhibition: { url: "https://example.com/beforeinfo", fetchedAt: `${date}T08:20:00+09:00` },
      },
      updatedAt: { exacta: `${date}T08:33:00+09:00`, trifecta: `${date}T08:33:00+09:00` },
      exacta: [{ combination: "1-2", odds: 3.1 }],
      plans: {
        adjusted: { second: 2, candidates: [], tickets: [{ combination: "1-2-3", odds: 5.6 }] },
        control: { second: 2, candidates: [], tickets: [{ combination: "1-2-3", odds: 5.6 }] },
      },
    },
    result: {
      evidence: { url: "https://example.com/result", fetchedAt: `${date}T08:45:00+09:00` },
      status: "official",
      payouts: { "1-3-2": 1240 },
      researchPayouts: {
        exacta: { "1-3": 420 },
        trio: { "1-2-3": 310 },
      },
      popularity: { "1-3-2": 4 },
      refundBoats: [],
      courses: [
        { boat: 1, course: 1, st: ".12", flying: false },
        { boat: 2, course: 2, st: ".16", flying: false },
        { boat: 3, course: 3, st: ".11", flying: false },
        { boat: 4, course: 4, st: ".19", flying: false },
        { boat: 5, course: 6, st: ".21", flying: false },
        { boat: 6, course: 5, st: ".14", flying: false },
      ],
      finishes: [
        { boat: 1, position: "1" },
        { boat: 3, position: "2" },
        { boat: 2, position: "3" },
        { boat: 4, position: "4" },
        { boat: 6, position: "5" },
        { boat: 5, position: "6" },
      ],
      kimarite: "逃げ",
    },
    ...overrides,
  };
}

function makeRacelistEntries() {
  return [1, 2, 3, 4, 5, 6].map((boat) => ({
    boat,
    racerId: `400${boat}`,
    name: `選手${boat}`,
    grade: (boat === 1 ? "A1" : boat === 3 ? "A2" : boat === 6 ? "B2" : "B1") as "A1" | "A2" | "B1" | "B2",
    flyingCount: 0,
    lateCount: 0,
    avgSt: 0.14 + boat * 0.01,
    nationalWinRate: 7.2 - boat * 0.5,
    national2Rate: 52.0 - boat * 4,
    national3Rate: 70.0 - boat * 4,
    localWinRate: 7.0 - boat * 0.4,
    local2Rate: 50.0 - boat * 3,
    local3Rate: 68.0 - boat * 3,
    motorNo: 10 + boat,
    motor2Rate: 42.5 - boat * 2,
    motor3Rate: 58.0 - boat * 2,
    boatNo: 20 + boat,
    boat2Rate: 35.0,
    boat3Rate: 50.0,
  }));
}

describe("boatrace practice shared logic", () => {
  it("builds pre-race info without leaking results, odds, or model plans", () => {
    const record = makeSampleRecord();
    const racelist = makeRacelistEntries();
    const pre = buildPracticePreRaceInfo(record, { racelist });

    const serialized = JSON.stringify(pre);
    expect(serialized).not.toContain("1240");
    expect(serialized).not.toContain("逃げ");
    expect(serialized).not.toContain("trifecta-two-v1");
    expect("result" in pre).toBe(false);
    expect("freeze" in pre).toBe(false);

    expect(pre.entries).toHaveLength(6);
    expect(pre.entries[0].nationalWinRate).toBe(6.7);
    expect(pre.entries[0].localWinRate).toBe(6.6);
    expect(pre.entries[0].motor2Rate).toBe(40.5);
    expect(pre.exhibition.entries[0].course).toBe(1);
    expect(pre.exhibition.entries[0].time).toBe(6.72);
    expect(pre.exhibition.entries[0].tilt).toBe(-0.5);
    expect(pre.exhibition.weather?.windSpeedM).toBe(3);
    expect(pre.exhibition.weather?.waveCm).toBe(2);
    expect(pre.dataCompleteness.hasRacelist).toBe(true);
    expect(pre.dataCompleteness.hasExhibition).toBe(true);
    expect(pre.dataCompleteness.hasWeather).toBe(true);
  });

  it("normalizes combinations and validates bet inputs", () => {
    expect(normalizePracticeCombination("trio", "3=1=2")).toBe("1-2-3");
    expect(normalizePracticeCombination("quinella", "4-2")).toBe("2-4");
    expect(normalizePracticeCombination("trifecta", " 1 - 3 - 2 ")).toBe("1-3-2");

    const parsed = parsePracticeCheckRequest({
      raceId: "2026-12-08-14-1",
      bets: [
        { ticketType: "3連単", combination: "1-3-2", amountYen: 200 },
        { ticketType: "wide", combination: "3=1", amountYen: 300 },
      ],
    });
    expect(parsed.bets[0].ticketType).toBe("trifecta");
    expect(parsed.bets[1].combination).toBe("1-3");
  });

  it("evaluates bets, calculates profit/popularity/course diffs, and explains misses", () => {
    const record = makeSampleRecord();
    const res = evaluatePracticeBets(record, [
      { ticketType: "trifecta", combination: "1-3-2", amountYen: 200 },
      { ticketType: "trifecta", combination: "1-2-3", amountYen: 100 },
      { ticketType: "exacta", combination: "1-3", amountYen: 100 },
    ]);

    expect(res.officialResult.kimarite).toBe("逃げ");
    expect(res.raceDiff.courseChanged).toBe(true);
    expect(res.raceDiff.courseComparisons.find((c) => c.boat === 5)?.changed).toBe(true);

    expect(res.betResults[0].status).toBe("hit");
    expect(res.betResults[0].payoutYen).toBe(2480);
    expect(res.betResults[0].popularity).toBe(4);

    expect(res.betResults[1].status).toBe("miss");
    expect(res.betResults[1].diffSummary).toContain("2着と3着が逆");

    expect(res.betResults[2].status).toBe("hit");
    expect(res.betResults[2].payoutYen).toBe(420);

    expect(res.summary.totalStakeYen).toBe(400);
    expect(res.summary.totalPayoutYen).toBe(2900);
    expect(res.summary.totalNetYen).toBe(2500);
    expect(res.summary.hitCount).toBe(2);
  });

  it("handles refund boats properly", () => {
    const record = makeSampleRecord();
    record.result!.refundBoats = [2];
    const res = evaluatePracticeBets(record, [
      { ticketType: "trifecta", combination: "1-2-3", amountYen: 500 },
    ]);
    expect(res.betResults[0].status).toBe("refund");
    expect(res.betResults[0].payoutYen).toBe(500);
    expect(res.betResults[0].netYen).toBe(0);
  });
});

describe("boatrace challenge helpers", () => {
  const meta = {
    minDate: "2026-10-05", maxDate: "2026-12-31",
    days: { "2026-10-05": { "02": 3 }, "2026-11-30": { "02": 1, "14": 2 }, "2026-12-31": { "14": 4 } },
  };
  it("turns the period choice into a date range within the archive", () => {
    expect(monthsBefore("2026-03-31", 1)).toBe("2026-02-28");
    expect(monthsBefore("2026-01-15", 3)).toBe("2025-10-15");
    expect(monthsBetween("2025-11-23", "2026-02-01")).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
    const custom = { from: "2026-12", to: "2026-11" };
    expect(challengeRange("1m", meta, custom)).toEqual({ from: "2026-11-30", to: "2026-12-31" });
    expect(challengeRange("3m", meta, custom)).toEqual({ from: "2026-10-05", to: "2026-12-31" });
    expect(challengeRange("custom", meta, custom)).toEqual({ from: "2026-11-01", to: "2026-12-31" });
    expect(challengeRange("all", { minDate: null, maxDate: null }, custom)).toBeNull();
    expect(countChallengeRaces(meta, { from: "2026-11-01", to: "2026-12-31" })).toEqual({ "02": 1, "14": 6 });
  });
  it("ranks odds and reads exhibition start times", () => {
    expect(rankOdds({ "1-2-3": 8, "1-3-2": 8, "2-1-3": 5.1, "3-1-2": 9, "4-1-2": 0 }).map((r) => [r.combination, r.rank]))
      .toEqual([["2-1-3", 1], ["1-2-3", 2], ["1-3-2", 2], ["3-1-2", 4]]);
    expect(["F.02", ".10", "0.15", "L", null].map(startSeconds)).toEqual([-0.02, 0.1, 0.15, null, null]);
  });

  it("manages virtual bankroll settings, resets, deductions, payouts, and history", () => {
    expect(parseChallengeBalanceInput("10,000")).toBe(10_000);
    expect(parseChallengeBalanceInput("0")).toBe(0);
    expect(parseChallengeBalanceInput("150")).toBeNull();
    expect(parseChallengeBalanceInput("-100")).toBeNull();

    const init = createInitialBankroll(DEFAULT_CHALLENGE_BALANCE_YEN, "2027-01-01T00:00:00Z");
    expect(init.balanceYen).toBe(10_000);
    expect(init.history).toHaveLength(1);

    const updatedInit = updateBankrollInitial(init, 50_000);
    expect(updatedInit.initialBalanceYen).toBe(50_000);
    expect(updatedInit.balanceYen).toBe(10_000);

    const manuallySet = setBankrollBalance(updatedInit, 20_000, "2027-01-01T00:01:00Z");
    expect(manuallySet.balanceYen).toBe(20_000);
    expect(manuallySet.history.at(-1)?.kind).toBe("set");
    expect(manuallySet.history.at(-1)?.netYen).toBe(10_000);

    const settled = applyChallengeBetSettlement(manuallySet, {
      raceId: "2026-12-08-14-1",
      date: "2026-12-08",
      label: "鳴門 1R",
      betCount: 2,
      hitCount: 1,
      refundCount: 0,
      stakeYen: 1_500,
      payoutYen: 4_200,
      at: "2027-01-01T00:02:00Z",
    });
    expect(settled.balanceAfterPurchase).toBe(18_500);
    expect(settled.nextState.balanceYen).toBe(22_700);
    expect(settled.entry.netYen).toBe(2_700);

    expect(() => applyChallengeBetSettlement(settled.nextState, {
      raceId: "2026-12-08-14-2",
      date: "2026-12-08",
      label: "鳴門 2R",
      betCount: 1,
      hitCount: 0,
      refundCount: 0,
      stakeYen: 30_000,
      payoutYen: 0,
    })).toThrow(/残金が不足/);

    const points = buildChallengeChartPoints(settled.nextState.history, settled.nextState.initialBalanceYen);
    expect(points.map((p) => p.balance)).toEqual([10_000, 20_000, 22_700]);

    const restored = loadChallengeBankroll(JSON.parse(JSON.stringify(settled.nextState)));
    expect(restored.balanceYen).toBe(22_700);
    expect(restored.history).toHaveLength(3);

    const afterReset = resetBankroll(restored, 30_000, "2027-01-01T00:03:00Z");
    expect(afterReset.initialBalanceYen).toBe(30_000);
    expect(afterReset.balanceYen).toBe(30_000);
    expect(afterReset.history).toHaveLength(1);
    expect(afterReset.history[0].kind).toBe("reset");
  });

  it("supports unlimited trifecta selections within balance and estimates payouts", () => {
    let bets = addChallengeBet([], "1-2-3", 100);
    bets = addChallengeBet(bets, "1-2-3", 500); // duplicate ignored
    expect(bets).toEqual([{ combination: "1-2-3", amountYen: 100 }]);
    bets = toggleChallengeBet(bets, "1-3-2", 200);
    expect(bets).toHaveLength(2);
    bets = updateChallengeBetAmount(bets, "1-2-3", 500);
    expect(summarizeChallengeBets(bets, 1_000)).toMatchObject({
      betCount: 2,
      totalStakeYen: 700,
      remainingAfterStakeYen: 300,
      canAfford: true,
      canSubmit: true,
    });
    expect(summarizeChallengeBets(bets, 600)).toMatchObject({
      canAfford: false,
      canSubmit: false,
    });
    expect(estimateChallengePayout(500, 12.4)).toBe(6_200);
    expect(estimateChallengePayout(500, undefined)).toBeNull();
    bets = removeChallengeBet(bets, "1-2-3");
    expect(bets).toEqual([{ combination: "1-3-2", amountYen: 200 }]);
  });

  it("accepts up to 120 trifecta bets in parsePracticeCheckRequest", () => {
    const boats = [1, 2, 3, 4, 5, 6];
    const allTrifectas: { ticketType: string; combination: string; amountYen: number }[] = [];
    for (const a of boats) {
      for (const b of boats) {
        if (b === a) continue;
        for (const c of boats) {
          if (c === a || c === b) continue;
          allTrifectas.push({ ticketType: "trifecta", combination: `${a}-${b}-${c}`, amountYen: 100 });
        }
      }
    }
    expect(allTrifectas).toHaveLength(120);
    const parsed = parsePracticeCheckRequest({
      raceId: "2026-12-08-14-1",
      predictor: "チャレンジ",
      savedOnly: true,
      bets: allTrifectas,
    });
    expect(parsed.bets).toHaveLength(120);
    expect(() => parsePracticeCheckRequest({
      raceId: "2026-12-08-14-1",
      bets: [...allTrifectas, { ticketType: "trifecta", combination: "1-2-3", amountYen: 100 }],
    })).toThrow(/0〜120件/);
  });
});

describe("boatrace practice API endpoints", () => {
  const seedCollector = async (page: (url: string) => Promise<{ html: string; evidence: { url: string; fetchedAt: string } }> = async () => {
    throw new Error("offline");
  }) => {
    const { state } = fakeState();
    const source = { page };
    const collector = new BoatCollector(state, source);

    const r1 = makeSampleRecord();
    const r2 = makeSampleRecord({
      id: "2026-12-08-03-2",
      venue: "03",
      venueName: "江戸川",
      number: 2,
      entries: [
        { boat: 1, name: "選手1", grade_original: "B1" },
        { boat: 2, name: "選手2", grade_original: "B1" },
        { boat: 3, name: "選手3", grade_original: "B1" },
        { boat: 4, name: "選手4", grade_original: "B1" },
        { boat: 5, name: "選手5", grade_original: "B1" },
        { boat: 6, name: "選手6", grade_original: "B2" },
      ],
      exhibition: {
        evidence: { url: "https://example.com/beforeinfo2", fetchedAt: "2026-12-08T08:20:00+09:00" },
        entries: [
          { boat: 1, course: 1, st: ".10", flying: false },
          { boat: 2, course: 2, st: ".15", flying: false },
          { boat: 3, course: 3, st: ".18", flying: false },
          { boat: 4, course: 4, st: ".20", flying: false },
          { boat: 5, course: 6, st: ".22", flying: false },
          { boat: 6, course: 5, st: ".25", flying: false },
        ],
        times: { 1: 6.72, 2: 6.78, 3: 6.80, 4: 6.85, 5: 6.88, 6: 6.91 },
      },
    });
    const r3Pending = makeSampleRecord({
      id: "2026-12-08-03-3",
      venue: "03",
      venueName: "江戸川",
      number: 3,
      result: undefined,
    });

    const archive = {
      version: "boatrace-archive-v1",
      date: "2026-12-08",
      records: [r1, r2, r3Pending],
      autoBets: [],
      research: [],
      shadowPredictions: [],
      officialObservations: [
        {
          raceId: r1.id,
          kind: "racelist",
          phase: "pre-cutoff",
          cutoff: r1.cutoff,
          evidence: { url: "https://example.com/rl1", fetchedAt: "2026-12-08T00:00:00Z" },
          complete: true,
          entries: makeRacelistEntries(),
        },
        {
          raceId: r2.id,
          kind: "racelist",
          phase: "pre-cutoff",
          cutoff: r2.cutoff,
          evidence: { url: "https://example.com/rl2", fetchedAt: "2026-12-08T00:00:00Z" },
          complete: true,
          entries: makeRacelistEntries().map((e) => ({ ...e, grade: e.boat === 6 ? "B2" : "B1" })),
        },
      ],
    };

    const importRes = await collector.route(
      new Request("https://internal/api/boatrace/archive/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(archive),
      }),
    );
    expect(importRes.status).toBe(200);
    return collector;
  };

  it("returns metadata and filtered random pre-race info without leaking results", async () => {
    const collector = await seedCollector();

    const metaRes = await collector.route(new Request("https://internal/api/boatrace/practice/meta"));
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { totalOfficialRaces: number; venues: { code: string }[] };
    expect(meta.totalOfficialRaces).toBe(2);
    expect(meta.venues.map((v) => v.code)).toEqual(["03", "14"]);

    const randomRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/random?venue=14&a1Count=1&boat1Grade=A1"),
    );
    expect(randomRes.status).toBe(200);
    const payload = (await randomRes.json()) as { race: Record<string, unknown>; poolCount: number };
    expect(payload.poolCount).toBe(1);
    expect(payload.race.raceId).toBe("2026-12-08-14-1");
    expect("result" in payload.race).toBe(false);

    const notFoundRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/random?venue=14&a1Count=3"),
    );
    expect(notFoundRes.status).toBe(404);
  });

  const challenge = (collector: BoatCollector, path = "") =>
    collector.route(new Request(`https://internal/api/boatrace/practice/challenge${path}`));

  it("draws a challenge race by venue and period without leaking the result", async () => {
    const collector = await seedCollector();
    const meta = await (await challenge(collector, "/meta")).json();
    // 結果が未確定の 03-3 は数えない
    expect(meta).toEqual({ minDate: "2026-12-08", maxDate: "2026-12-08", days: { "2026-12-08": { "03": 1, "14": 1 } } });

    const res = await challenge(collector, "?from=2026-12-01&to=2026-12-31&venues=14,24");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).race.raceId).toBe("2026-12-08-14-1");
    expect(text).not.toMatch(/1240|逃げ|finishes|payout/);

    // 出題済みは避け、それしか残っていなければ再び出す
    const both = "?from=2026-12-01&to=2026-12-31&venues=03,14&exclude=2026-12-08-14-1";
    for (let i = 0; i < 5; i++) expect((await (await challenge(collector, both)).json() as { race: { venue: string } }).race.venue).toBe("03");
    expect((await challenge(collector, `${both},2026-12-08-03-2`)).status).toBe(200);

    expect((await challenge(collector, "?from=2026-11-01&to=2026-11-30&venues=14")).status).toBe(404);
    expect((await challenge(collector, "?from=2026-12-01&to=2026-12-31&venues=")).status).toBe(400);
    expect((await challenge(collector, "?from=x&to=2026-12-31&venues=14")).status).toBe(400);
    expect((await challenge(collector, "?from=2026-12-01&to=2026-12-31&venues=25")).status).toBe(400);
  });

  it("fetches closing odds once, never treats on-sale odds as closing, and stays playable offline", async () => {
    const boats = [1, 2, 3, 4, 5, 6];
    const columns = boats.map((a) => boats.filter((b) => b !== a).flatMap((b) => boats.filter((c) => c !== a && c !== b)
      .map((c, i) => `${i ? "" : `<td rowspan="4">${b}</td>`}<td>${c}</td><td class="oddsPoint">${a}${b}${c}</td>`)));
    const table = `<table><thead><tr>${boats.map((b) => `<th>${b}</th><th colspan="2">選手</th>`).join("")}</tr></thead><tbody>${
      columns[0].map((_, i) => `<tr>${columns.map((col) => col[i]).join("")}</tr>`).join("")}</tbody></table>`;
    let label = '<p class="tab4_refreshText">オッズ更新時間 08:30</p>';
    const urls: string[] = [];
    const collector = await seedCollector(async (url) => {
      urls.push(url);
      return { html: label + table, evidence: { url, fetchedAt: "2026-12-30T00:00:00Z" } };
    });
    const odds = async () => (await challenge(collector, "/odds?raceId=2026-12-08-14-1")).json() as Promise<{ phase: string; prices: Record<string, number> }>;
    expect(await odds()).toEqual({ phase: "unavailable", prices: {} });
    label = '<p class="tab4_time">締切時オッズ</p>';
    // 先読みと表示が重なっても、公式サイトへは1回だけ読みに行く
    const [closing, shared] = await Promise.all([odds(), odds()]);
    expect(shared).toEqual(closing);
    expect(closing.phase).toBe("closing");
    expect(Object.keys(closing.prices)).toHaveLength(120);
    expect(closing.prices["6-5-4"]).toBe(654);
    expect(await odds()).toEqual(closing);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("odds3t?hd=20261208&jcd=14&rno=1");

    expect(await (await challenge(await seedCollector(), "/odds?raceId=2026-12-08-14-1")).json()).toEqual({ phase: "unavailable", prices: {} });
    expect((await challenge(collector, "/odds?raceId=2026-12-08-03-3")).status).toBe(409);
    expect((await challenge(collector, "/odds?raceId=nope")).status).toBe(404);
  });

  it("checks a challenge from saved results only", async () => {
    let requests = 0;
    const collector = await seedCollector(async () => { requests++; throw new Error("offline"); });
    const check = (savedOnly: boolean) => collector.route(new Request("https://internal/api/boatrace/practice/check", {
      method: "POST",
      body: JSON.stringify({ raceId: "2026-12-08-14-1", savedOnly, bets: [{ ticketType: "wide", combination: "1-3", amountYen: 100 }] }),
    }));
    expect((await check(true)).status).toBe(200);
    expect(requests).toBe(0);
    await check(false);
    expect(requests).toBe(1);
  });

  it("checks submitted bets against stored race results and rejects unresulted races", async () => {
    const collector = await seedCollector();

    const checkRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-12-08-14-1",
          bets: [{ ticketType: "trifecta", combination: "1-3-2", amountYen: 100 }],
        }),
      }),
    );
    expect(checkRes.status).toBe(200);
    const body = (await checkRes.json()) as { summary: { totalPayoutYen: number; isHit: boolean } };
    expect(body.summary.isHit).toBe(true);
    expect(body.summary.totalPayoutYen).toBe(1240);

    const pendingRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-12-08-03-3",
          bets: [{ ticketType: "trifecta", combination: "1-2-3", amountYen: 100 }],
        }),
      }),
    );
    expect(pendingRes.status).toBe(409);
  });

  it("parses all ticket payouts from raceresult HTML", () => {
    const html = `
      <table>
        <thead><tr><th>勝式</th><th>組番</th><th>払戻金</th><th>人気</th></tr></thead>
        <tbody><tr><td>3連単</td><td>1-3-2</td><td class="is-payout1">¥1,240</td><td>4</td></tr></tbody>
        <tbody><tr><td>3連複</td><td>1=2=3</td><td class="is-payout1">¥310</td><td>2</td></tr></tbody>
        <tbody><tr><td>2連単</td><td>1-3</td><td class="is-payout1">¥420</td><td>2</td></tr></tbody>
        <tbody><tr><td>2連複</td><td>1=3</td><td class="is-payout1">¥280</td><td>2</td></tr></tbody>
        <tbody>
          <tr><td>拡連複</td><td>1=3</td><td class="is-payout1">¥180</td><td>2</td></tr>
          <tr><td>1=2</td><td class="is-payout1">¥140</td><td>1</td></tr>
        </tbody>
        <tbody><tr><td>単勝</td><td>1</td><td class="is-payout1">¥150</td><td></td></tr></tbody>
        <tbody>
          <tr><td>複勝</td><td>1</td><td class="is-payout1">¥110</td><td></td></tr>
          <tr><td>3</td><td class="is-payout1">¥160</td><td></td></tr>
        </tbody>
      </table>
      <table><thead><tr><th>決まり手</th></tr></thead><tbody><tr><td>逃げ</td></tr></tbody></table>
    `;
    const parsed = parseAllResultPayouts({
      html,
      evidence: { url: "https://example.com/result", fetchedAt: "2026-12-08T08:45:00Z" },
    });
    expect(parsed.kimarite).toBe("逃げ");
    expect(parsed.payouts.quinella).toEqual({ "1-3": 280 });
    expect(parsed.payouts.wide).toEqual({ "1-3": 180, "1-2": 140 });
    expect(parsed.payouts.win).toEqual({ "1": 150 });
    expect(parsed.payouts.place).toEqual({ "1": 110, "3": 160 });
  });

  it("filters weakness drill races with singleFlying, nonStandardEntry, and boat1Grade=B1以下", async () => {
    const collector = await seedCollector();

    // r1 (14-1): boat1=A1, exhibition boat6 flying=true (singleFlying), courses 1-6 (standard)
    const sfRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/random?singleFlying=true"),
    );
    expect(sfRes.status).toBe(200);
    const sfBody = (await sfRes.json()) as { race: { raceId: string }; poolCount: number };
    expect(sfBody.poolCount).toBe(1);
    expect(sfBody.race.raceId).toBe("2026-12-08-14-1");
    expect("result" in sfBody.race).toBe(false);

    // r2 (03-2): boat1=B1, exhibition boat6 course=5, boat5 course=6 (nonStandardEntry)
    const nsRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/random?nonStandardEntry=true&boat1Grade=B1以下&venue=03"),
    );
    expect(nsRes.status).toBe(200);
    const nsBody = (await nsRes.json()) as { race: { raceId: string }; poolCount: number };
    expect(nsBody.poolCount).toBe(1);
    expect(nsBody.race.raceId).toBe("2026-12-08-03-2");
    expect("result" in nsBody.race).toBe(false);

    // Combined impossible condition
    const emptyRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/random?singleFlying=true&nonStandardEntry=true"),
    );
    expect(emptyRes.status).toBe(404);
  });

  it("saves check history with predictor tags and aggregates stats by predictor, venue, ticketType, and condition", async () => {
    const collector = await seedCollector();

    // 1. soso: hit on 14-1
    const res1 = await collector.route(
      new Request("https://internal/api/boatrace/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-12-08-14-1",
          predictor: "soso",
          bets: [{ ticketType: "trifecta", combination: "1-3-2", amountYen: 100 }],
        }),
      }),
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { predictor: string | null; historyId: number | null; missReasonTags: unknown[] };
    expect(body1.predictor).toBe("soso");
    expect(body1.historyId).toBeTypeOf("number");
    expect(body1.missReasonTags).toEqual([]);

    // 2. soso: miss on 03-2
    const res2 = await collector.route(
      new Request("https://internal/api/boatrace/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-12-08-03-2",
          predictor: "soso",
          bets: [{ ticketType: "trifecta", combination: "4-5-6", amountYen: 200 }],
        }),
      }),
    );
    expect(res2.status).toBe(200);

    // 3. poire: miss on 14-1 (without predictor compatibility check + with predictor)
    const res3 = await collector.route(
      new Request("https://internal/api/boatrace/practice/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          raceId: "2026-12-08-14-1",
          predictor: "poire",
          bets: [{ ticketType: "exacta", combination: "2-1", amountYen: 100 }],
        }),
      }),
    );
    expect(res3.status).toBe(200);

    const sosoStatsRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/stats?predictor=soso"),
    );
    expect(sosoStatsRes.status).toBe(200);
    const sosoStats = (await sosoStatsRes.json()) as {
      predictor: string | null;
      availablePredictors: string[];
      overall: { n: number; hitCount: number; totalStakeYen: number; totalPayoutYen: number; totalNetYen: number; lowSample: boolean };
      byVenue: { key: string; n: number }[];
      byTicketType: { key: string; n: number }[];
      byCondition: {
        singleFlying: { key: string; n: number }[];
        nonStandardEntry: { key: string; n: number }[];
        boat1Grade: { key: string; n: number }[];
        a1Count: { key: string; n: number }[];
      };
      missReasonCounts: { code: string; count: number }[];
    };
    expect(sosoStats.predictor).toBe("soso");
    expect(sosoStats.availablePredictors).toEqual(["poire", "soso"]);
    expect(sosoStats.overall.n).toBe(2);
    expect(sosoStats.overall.hitCount).toBe(1);
    expect(sosoStats.overall.totalStakeYen).toBe(300);
    expect(sosoStats.overall.totalPayoutYen).toBe(1240);
    expect(sosoStats.overall.totalNetYen).toBe(940);
    expect(sosoStats.overall.lowSample).toBe(true);
    expect(sosoStats.byVenue.map((v) => v.key).sort()).toEqual(["03", "14"]);
    expect(sosoStats.byTicketType[0].key).toBe("trifecta");
    expect(sosoStats.byCondition.singleFlying.find((b) => b.key === "true")?.n).toBe(1);
    expect(sosoStats.byCondition.nonStandardEntry.find((b) => b.key === "true")?.n).toBe(1);
    expect(sosoStats.byCondition.boat1Grade.find((b) => b.key === "B1以下")?.n).toBe(1);
    expect(sosoStats.byCondition.a1Count.find((b) => b.key === "1")?.n).toBe(1);
    expect(sosoStats.missReasonCounts.some((c) => c.code === "axis_out_of_top3")).toBe(true);

    const allStatsRes = await collector.route(
      new Request("https://internal/api/boatrace/practice/stats"),
    );
    const allStats = (await allStatsRes.json()) as { overall: { n: number } };
    expect(allStats.overall.n).toBe(3);
  });

  it("generates machine-detected missReasonTags for misses and omits them on hits", () => {
    const record = makeSampleRecord({
      exhibition: {
        evidence: { url: "https://example.com/beforeinfo", fetchedAt: "2026-12-08T08:20:00+09:00" },
        entries: [
          { boat: 1, course: 1, st: ".10", flying: false },
          { boat: 2, course: 2, st: ".15", flying: false },
          { boat: 3, course: 3, st: ".18", flying: false },
          { boat: 4, course: 4, st: ".20", flying: false },
          { boat: 5, course: 5, st: ".22", flying: false },
          { boat: 6, course: 6, st: ".25", flying: true },
        ],
      },
      result: {
        status: "official",
        evidence: { url: "https://example.com/result", fetchedAt: "2026-12-08T08:45:00+09:00" },
        finishes: [
          { boat: 1, position: "1" },
          { boat: 6, position: "2" },
          { boat: 2, position: "3" },
          { boat: 3, position: "4" },
          { boat: 4, position: "5" },
          { boat: 5, position: "6" },
        ],
        payouts: { "1-6-2": 8500 },
        popularity: { "1-6-2": 24 },
        refundBoats: [],
        courses: [
          { boat: 1, course: 1, st: ".10", flying: false },
          { boat: 2, course: 2, st: ".12", flying: false },
          { boat: 3, course: 4, st: ".15", flying: false },
          { boat: 4, course: 3, st: ".18", flying: false },
          { boat: 5, course: 5, st: ".20", flying: false },
          { boat: 6, course: 6, st: ".21", flying: false },
        ],
      },
    });

    const missEval = evaluatePracticeBets(record, [
      { ticketType: "trifecta", combination: "3-4-5", amountYen: 100 },
    ]);
    const codes = missEval.missReasonTags.map((t) => t.code);
    expect(codes).toContain("axis_out_of_top3");
    expect(codes).toContain("no_boat1_head");
    expect(codes).toContain("course_changed");
    expect(codes).toContain("single_flying_in_top3");
    expect(codes).toContain("upset_payout");

    const reversedEval = evaluatePracticeBets(record, [
      { ticketType: "trifecta", combination: "6-1-2", amountYen: 100 },
    ]);
    expect(reversedEval.missReasonTags.map((t) => t.code)).toContain("order_reversed");

    const hitEval = evaluatePracticeBets(record, [
      { ticketType: "trifecta", combination: "1-6-2", amountYen: 100 },
    ]);
    expect(hitEval.missReasonTags).toEqual([]);
  });

  it("falls back to record.entries stats without leaking result.weather across all pre-race paths", () => {
    const baseRecord: BoatRecord = {
      id: "2026-12-08-14-9",
      date: "2026-12-08",
      venue: "14",
      venueName: "鳴門",
      number: 9,
      cutoff: "2026-12-08T01:30:00Z",
      program: { url: "https://example.com/program", fetchedAt: "2026-12-08T00:00:00Z" },
      entries: [1, 2, 3, 4, 5, 6].map((boat) => ({
        boat,
        name: `選手${boat}`,
        grade_original: boat <= 2 ? "A1" : "B1",
        nationalWinRate: Number((7.0 - boat * 0.3).toFixed(2)),
        localWinRate: Number((6.9 - boat * 0.3).toFixed(2)),
        motor2Rate: 40.0 - boat * 2,
      })),
      exhibition: {
        evidence: { url: "https://example.com/before", fetchedAt: "2026-12-08T01:00:00Z" },
        entries: [1, 2, 3, 4, 5, 6].map((boat) => ({ boat, course: boat, st: ".14", flying: false })),
        times: { 1: 6.7, 2: 6.72, 3: 6.75, 4: 6.78, 5: 6.8, 6: 6.85 },
        weather: { weather: "晴", temperatureC: 18, windSpeedM: null, windDirection: null, waterTemperatureC: null, waveCm: null },
      },
      result: {
        evidence: { url: "https://example.com/result", fetchedAt: "2026-12-08T02:00:00Z" },
        status: "official",
        payouts: { "1-2-3": 1000 },
        refundBoats: [],
        courses: [1, 2, 3, 4, 5, 6].map((boat) => ({ boat, course: boat, st: ".14", flying: false })),
        finishes: [1, 2, 3, 4, 5, 6].map((boat, idx) => ({ boat, position: String(idx + 1) })),
        weather: { weather: "曇り", temperatureC: 19, windSpeedM: 3, windDirection: 4, waterTemperatureC: 16, waveCm: 2 },
      },
    };

    const pre = buildPracticePreRaceInfo(baseRecord);
    expect(pre.entries[0]).toMatchObject({
      nationalWinRate: 6.7,
      localWinRate: 6.6,
      motor2Rate: 38,
    });
    expect(pre.exhibition.source).toBe("record-exhibition");
    expect(pre.exhibition.weather).toMatchObject({
      weather: "晴",
      windSpeedM: null,
      waveCm: null,
    });
    expect(pre.dataCompleteness.hasRacelist).toBe(true);
    expect(pre.dataCompleteness.hasWeather).toBe(false);
    expect(pre.dataCompleteness.missingFields).toEqual(["weather"]);

    // beforeinfo-pre-cutoff path
    const preCutoff = buildPracticePreRaceInfo(baseRecord, {
      beforeinfo: {
        phase: "pre-cutoff",
        fetchedAt: "2026-12-08T01:10:00Z",
        entries: [1, 2, 3, 4, 5, 6].map((boat) => ({ boat, course: boat, st: ".13", flying: false })),
        times: { 1: 6.71, 2: 6.73, 3: 6.75, 4: 6.78, 5: 6.8, 6: 6.85 },
        weather: { weather: null, temperatureC: null, windSpeedM: null, windDirection: null, waterTemperatureC: null, waveCm: null },
      },
    });
    expect(preCutoff.exhibition.source).toBe("beforeinfo-pre-cutoff");
    expect(preCutoff.exhibition.weather).toMatchObject({ weather: "晴", windSpeedM: null, waveCm: null });
    expect(preCutoff.dataCompleteness.hasWeather).toBe(false);
    expect(preCutoff.dataCompleteness.missingFields).toEqual(["weather"]);

    // freeze path
    const freezeRecord: BoatRecord = {
      ...baseRecord,
      exhibition: undefined,
      freeze: {
        version: "trifecta-two-v1",
        cutoff: "2026-12-08T01:30:00Z",
        frozenAt: "2026-12-08T01:25:00Z",
        program: baseRecord.program,
        stakePerTicket: 100,
        evidence: {
          exacta: { url: "https://example.com/exacta", fetchedAt: "2026-12-08T01:20:00Z" },
          trifecta: { url: "https://example.com/trifecta", fetchedAt: "2026-12-08T01:20:00Z" },
          exhibition: { url: "https://example.com/before", fetchedAt: "2026-12-08T01:15:00Z" },
        },
        updatedAt: { exacta: "2026-12-08T01:20:00Z", trifecta: "2026-12-08T01:20:00Z" },
        exacta: [{ combination: "1-2", odds: 3.1 }],
        plans: {
          adjusted: { second: 2, candidates: [], tickets: [{ combination: "1-2-3", odds: 5.6 }] },
          control: { second: 2, candidates: [], tickets: [{ combination: "1-2-3", odds: 5.6 }] },
        },
        entries: [1, 2, 3, 4, 5, 6].map((boat) => ({
          boat,
          name: `選手${boat}`,
          grade_original: "A1",
          grade_adjusted: "A1",
          exhibitionCourse: boat,
          exhibitionST: ".14",
          exhibitionF: false,
          exhibitionSeconds: 6.7 + boat * 0.02,
          exhibitionTilt: -0.5,
        })),
      },
    };
    const freezePre = buildPracticePreRaceInfo(freezeRecord);
    expect(freezePre.exhibition.source).toBe("freeze");
    expect(freezePre.exhibition.weather).toBeNull();
    expect(freezePre.dataCompleteness.hasWeather).toBe(false);
    expect(freezePre.dataCompleteness.missingFields).toEqual(["weather"]);

    // beforeinfo-post-cutoff path
    const postCutoff = buildPracticePreRaceInfo(
      { ...baseRecord, exhibition: undefined },
      {
        beforeinfo: {
          phase: "post-cutoff",
          fetchedAt: "2026-12-08T01:35:00Z",
          entries: [1, 2, 3, 4, 5, 6].map((boat) => ({ boat, course: boat, st: ".13", flying: false })),
          times: { 1: 6.71, 2: 6.73, 3: 6.75, 4: 6.78, 5: 6.8, 6: 6.85 },
          weather: undefined,
        },
      },
    );
    expect(postCutoff.exhibition.source).toBe("beforeinfo-post-cutoff");
    expect(postCutoff.exhibition.weather).toBeNull();
    expect(postCutoff.dataCompleteness.hasWeather).toBe(false);
    expect(postCutoff.dataCompleteness.missingFields).toEqual(["weather"]);

    // none path
    const nonePre = buildPracticePreRaceInfo({ ...baseRecord, exhibition: undefined });
    expect(nonePre.exhibition.source).toBe("none");
    expect(nonePre.exhibition.weather).toBeNull();
    expect(nonePre.dataCompleteness.hasWeather).toBe(false);
    expect(nonePre.dataCompleteness.missingFields).toEqual(["exhibition", "weather"]);
  });
});
