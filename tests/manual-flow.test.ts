import { beforeEach, describe, expect, it } from "vitest";
import { obj, rows, type Row } from "../packages/shared/src/domain";
import { MemoryRepository } from "../packages/shared/src/repository";
import { route } from "../workers/api/src/index";
import { analytics, predictionSamples } from "../workers/api/src/analytics";
import { purchaseStats } from "../workers/api/src/betting";
import { rankPerformance } from "../workers/api/src/rank-analytics";

const PRE_START = "2026-12-13T10:30:00.000Z"; // 2026-12-13 19:30 JST (before 20:20 JST)
const POST_START = "2026-12-13T11:30:00.000Z"; // 2026-12-13 20:30 JST (after 20:20 JST)
const RESULT_TIME = "2026-12-13T12:00:00.000Z"; // 2026-12-13 21:00 JST

const KOCHI_HORSES = [
  { horse_number: 1, horse_name: "ホースイチ", jockey: "赤岡修次" },
  { horse_number: 3, horse_name: "ホースサン", jockey: "宮川実" },
  { horse_number: 8, horse_name: "ホースハチ", jockey: "永森大智" },
  { horse_number: 10, horse_name: "ホースジュウ", jockey: "林謙佑" },
  { horse_number: 12, horse_name: "ホースジュウニ", jockey: "岡村卓弥" },
];

async function post(repo: MemoryRepository, path: string, body: Row, now: string) {
  return (await route(
    repo,
    new Request(`https://local${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    now,
  )) as Row;
}

async function getJson(repo: MemoryRepository, path: string, now: string) {
  return (await route(
    repo,
    new Request(`https://local${path}`, { method: "GET" }),
    now,
  )) as Row;
}

describe("Issue #186 manual race -> prediction -> bet -> result -> learning flow", () => {
  let repo: MemoryRepository;

  beforeEach(() => {
    repo = new MemoryRepository();
  });

  it("completes race registration, auto-locked/adopted prediction, and user actual bet in one flow before start, then settles and records review", async () => {
    // 1. One-stop chat-style registration (2026-12-13 Kochi 11R, trio 8-1,3,10,12, 600 yen)
    const recorded = await post(
      repo,
      "/api/manual/record",
      {
        date_jst: "2026-12-13",
        track: "高知",
        race_no: 11,
        race_name: "双名島特別",
        scheduled_start_at_jst: "2026-12-13T20:20:00+09:00",
        distance_m: 1400,
        surface: "ダート",
        horses: KOCHI_HORSES,
        rationale: "8番を軸に、先行力のある1,3,10,12番へ流す",
        producer: "chat_ai",
        bets: [
          { ticket_type: "trio", selections: [1, 3, 8], amount_yen: 100, bet_source: "user_actual" },
          { ticket_type: "trio", selections: [1, 8, 10], amount_yen: 100, bet_source: "user_actual" },
          { ticket_type: "trio", selections: [1, 8, 12], amount_yen: 100, bet_source: "user_actual" },
          { ticket_type: "trio", selections: [3, 8, 10], amount_yen: 100, bet_source: "user_actual" },
          { ticket_type: "trio", selections: [3, 8, 12], amount_yen: 100, bet_source: "user_actual" },
          { ticket_type: "trio", selections: [8, 10, 12], amount_yen: 100, bet_source: "user_actual" },
        ],
      },
      PRE_START,
    );

    expect(recorded.status).toBe("complete");
    expect(recorded.is_post_start).toBe(false);
    const raceInfo = obj(recorded.race);
    const predInfo = obj(recorded.prediction);
    expect(predInfo.status).toBe("locked");
    expect(predInfo.auto_locked).toBe(true);
    expect(predInfo.adopted).toBe(true);
    expect(rows(recorded.bets)).toHaveLength(6);
    expect(rows(recorded.bets).every((b) => b.status === "confirmed")).toBe(true);

    // 2. Race appears in GET /api/races?date=2026-12-13
    const dayView = await getJson(repo, "/api/races?date=2026-12-13", PRE_START);
    expect(rows(dayView.races)).toHaveLength(1);
    expect(rows(dayView.races)[0]!.race_id).toBe(raceInfo.race_id);

    // 3. Auto-adoption was created without separate lock/adopt calls
    expect(await repo.list("prediction_adoptions")).toHaveLength(1);

    // 4. Record official result + settle + review in one call
    const settled = await post(
      repo,
      "/api/manual/results",
      {
        race_id: raceInfo.race_id,
        finish_order: [8, 3, 10, 1, 12],
        payouts: [
          { ticket_type: "trio", selections: [3, 8, 10], payout_per_100_yen: 2450 },
        ],
        source_url: "https://www.keiba.go.jp/KeibaWeb/TodayRaceInfo/RaceMarkTable?k_raceDate=2026%2f12%2f13&k_raceNo=11&k_babaCode=31",
        review: {
          observations: ["8番が先行して押し切り、3-8-10の三連複が的中"],
          hypotheses: ["高知1400mは先行位置取りが安定"],
          unknowns: ["馬場含水率の公式値"],
          validation_plan: ["次回高知1400mでも先行勢を重視"],
        },
      },
      RESULT_TIME,
    );

    expect(settled.status).toBe("complete");
    expect(rows(settled.settlements)).toHaveLength(6);
    expect(settled.review).toBeTruthy();

    // 5. Verify purchaseStats (600 yen stake, 2450 yen payout -> +1850 net)
    const stats = await purchaseStats(repo);
    expect(stats.purchased_tickets).toBe(6);
    expect(stats.settled_tickets).toBe(6);
    expect(stats.stake_yen).toBe(600);
    expect(stats.payout_yen).toBe(2450);
    expect(stats.net_yen).toBe(1850);

    // 6. Verify rank analytics includes the adopted locked prediction
    const rankPerf = await rankPerformance(repo);
    expect(rankPerf.sample_races).toBe(1);
  });

  it("supports separate manual steps without manual lock/adopt endpoints", async () => {
    const race = await post(
      repo,
      "/api/manual/races",
      {
        date_jst: "2026-12-13",
        track: "高知",
        race_number: 12,
        scheduled_start_at_jst: "2026-12-13T20:50:00+09:00",
        horses: KOCHI_HORSES,
      },
      PRE_START,
    );
    expect(race.status).toBe("registered");

    const pred = await post(
      repo,
      "/api/manual/predictions",
      {
        race_id: race.race_id,
        rationale: "単勝1点勝負",
        recommendations: [{ ticket_type: "win", selections: [8], suggested_amount_yen: 500 }],
      },
      PRE_START,
    );
    expect(pred.status).toBe("locked");
    expect(pred.auto_locked).toBe(true);

    // prediction_id can be omitted; resolves adopted prediction automatically
    const bet = await post(
      repo,
      "/api/manual/bets",
      {
        race_id: race.race_id,
        ticket_type: "win",
        selections: [8],
        amount_yen: 500,
        bet_source: "virtual",
      },
      PRE_START,
    );
    expect(bet.status).toBe("confirmed");
    expect(bet.is_post_start).toBe(false);
  });

  it("marks post-start registrations as late entries and excludes them from formal learning and bankroll stats", async () => {
    const lateRecorded = await post(
      repo,
      "/api/manual/record",
      {
        date_jst: "2026-12-13",
        track: "高知",
        race_no: 11,
        scheduled_start_at_jst: "2026-12-13T20:20:00+09:00",
        horses: KOCHI_HORSES,
        rationale: "発走後の振り返り記録",
        bets: [
          { ticket_type: "win", selections: [8], amount_yen: 500, bet_source: "user_actual" },
        ],
      },
      POST_START,
    );

    expect(lateRecorded.is_post_start).toBe(true);
    expect(lateRecorded.timing_status).toBe("post_start");
    expect(obj(lateRecorded.prediction).status).toBe("post_start");
    expect(obj(lateRecorded.prediction).adopted).toBe(false);
    expect(rows(lateRecorded.bets)[0]!.status).toBe("post_start");

    // Not adopted -> excluded from formal learning & rank analytics & bankroll stats
    expect(await repo.list("prediction_adoptions")).toHaveLength(0);

    const resultOut = await post(
      repo,
      "/api/manual/results",
      {
        race_id: obj(lateRecorded.race).race_id,
        finish_order: [8, 3, 10, 1, 12],
        payouts: [{ ticket_type: "win", selections: [8], payout_per_100_yen: 320 }],
        review: {
          observations: ["後出しメモの振り返り"],
          hypotheses: [],
          unknowns: [],
          validation_plan: [],
        },
      },
      RESULT_TIME,
    );
    expect(resultOut.review).toBeTruthy();
    expect(obj(obj(resultOut.review).evidence_json).is_post_start).toBe(true);

    // Formal stats must remain 0
    const stats = await purchaseStats(repo);
    expect(stats.purchased_tickets).toBe(0);
    expect(stats.stake_yen).toBe(0);

    const samples = await predictionSamples(repo);
    expect(samples.samples).toHaveLength(0);

    const evalSummary = await analytics(repo);
    expect(evalSummary.sample_races).toBe(0);

    const rankPerf = await rankPerformance(repo);
    expect(rankPerf.sample_races).toBe(0);
  });
});
