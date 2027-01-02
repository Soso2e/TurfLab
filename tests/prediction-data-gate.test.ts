import { describe, expect, it } from "vitest";
import { evaluatePredictionDataGate } from "../scripts/prediction-data-gate";
import type { Row } from "../packages/shared/src/domain";

function run(date: string, track: string, distance: number, finish: number, corners: number[]): Row {
  return { date_jst: date, track, distance_m: distance, finish, corners };
}

function basePack(horses: Row[]): Row {
  return {
    race: {
      race_date_jst: "2027-01-01",
      race_number: 9,
      scheduled_start_at: "2027-01-01T17:20:00+09:00",
    },
    track: { name: "高知競馬場" },
    course: { distance_m: 1600, surface: "ダート" },
    entries: [
      { horse_number: 1, horse_name: "ロジルーラー", jockey_name: "多田羅誠也", status: "active" },
      { horse_number: 7, horse_name: "メジロピオラ", jockey_name: "井上瑛太", status: "active" },
    ],
    research: {
      going: "不良",
      horses,
    },
  };
}

describe("evaluatePredictionDataGate", () => {
  it("returns ready when every active horse has 3+ runs with corners and track bias is eligible", () => {
    const pack = basePack([
      {
        horse_number: 1,
        recent_runs: [
          run("2026-12-20", "高知", 1600, 2, [2, 2, 1]),
          run("2026-12-06", "高知", 1300, 2, [6, 5, 2]),
          run("2026-11-22", "高知", 1400, 1, [3, 3, 2]),
        ],
      },
      {
        horse_number: 7,
        recent_runs: [
          run("2026-12-05", "高知", 1600, 5, [1, 1, 2]),
          run("2026-11-22", "高知", 1600, 3, [4, 4, 3]),
          run("2026-11-08", "高知", 1400, 2, [5, 5, 4]),
        ],
      },
    ]);

    const result = evaluatePredictionDataGate(pack, {
      now: "2027-01-01T16:50:00+09:00",
      trends: { track_bias: { eligible: true, races: 5, runners: 52 } },
    });

    expect(result.status).toBe("ready");
    expect(result.ready).toBe(true);
    expect(result.missing.filter((m) => m.required)).toHaveLength(0);
    expect(result.same_day_bias.status).toBe("observed");
    expect(result.summary_markdown).toContain("ready");
  });

  it("flags fill_required when a horse has only 1 corner run (Kochi 9R lesson)", () => {
    const pack = basePack([
      {
        horse_number: 1,
        recent_runs: [
          run("2026-12-20", "高知", 1400, 2, [2, 2, 1]),
          run("2026-12-06", "高知", 1300, 2, [6, 5, 2]),
        ],
      },
      {
        horse_number: 7,
        recent_runs: [run("2026-12-05", "高知", 1600, 5, [1, 1, 2])],
      },
    ]);

    const result = evaluatePredictionDataGate(pack, {
      now: "2027-01-01T17:00:00+09:00",
      trends: null,
    });

    expect(result.status).toBe("fill_required");
    expect(result.ready).toBe(false);
    const horse7Missing = result.missing.filter((m) => m.horse_number === 7 && m.required);
    expect(horse7Missing.some((m) => m.item === "recent_runs")).toBe(true);
    expect(horse7Missing.some((m) => m.item === "corner_positions")).toBe(true);
    expect(horse7Missing[0]?.query_hint).toContain("メジロピオラ");
    const horse1Audit = result.horses.find((h) => h.horse_number === 1);
    expect(horse1Audit?.is_new_distance).toBe(true);
    expect(result.same_day_bias.status).toBe("missing");
  });

  it("downgrades to provisional when close to start with missing required data", () => {
    const pack = basePack([
      { horse_number: 1, recent_runs: [run("2026-12-20", "高知", 1400, 2, [])] },
      { horse_number: 7, recent_runs: [] },
    ]);

    const result = evaluatePredictionDataGate(pack, {
      now: "2027-01-01T17:15:00+09:00",
      minMinutesForFill: 10,
      allowProvisional: true,
    });

    expect(result.status).toBe("provisional");
    expect(result.minutes_to_start).toBe(5);
  });

  it("returns skip after scheduled start when required data is missing", () => {
    const pack = basePack([
      { horse_number: 1, recent_runs: [] },
      { horse_number: 7, recent_runs: [] },
    ]);

    const result = evaluatePredictionDataGate(pack, {
      now: "2027-01-01T17:21:00+09:00",
    });

    expect(result.status).toBe("skip");
  });
});
