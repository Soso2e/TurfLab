import { describe, expect, it } from "vitest";
import {
  filterAndSortBoatRaces,
  formatJstTime,
  getJstHourMinute,
  getTimeBand,
  groupBoatRacesByHour,
  groupBoatRacesByVenue,
  summarizeTimeBands,
  summarizeVenues,
  type BoatRaceScheduleItem,
} from "../apps/web/src/boatrace-schedule";

function makeRace(overrides: Partial<BoatRaceScheduleItem>): BoatRaceScheduleItem {
  return {
    id: "race-1",
    venueName: "芦屋",
    number: 1,
    cutoff: "2026-12-01T08:50:00+09:00",
    state: "scheduled",
    tickets: [],
    net: null,
    ...overrides,
  };
}

describe("boatrace-schedule JST time helpers", () => {
  it("converts UTC ISO string to JST hour and minute", () => {
    // 2026-12-01T00:05:00Z = 09:05 JST
    expect(getJstHourMinute("2026-12-01T00:05:00Z")).toEqual({ hour: 9, minute: 5 });
    expect(formatJstTime("2026-12-01T00:05:00Z")).toBe("09:05");
    expect(getJstHourMinute(null)).toBeNull();
    expect(formatJstTime(null)).toBe("時刻未取得");
  });

  it("classifies JST time bands correctly", () => {
    expect(getTimeBand("2026-12-01T08:50:00+09:00")).toBe("morning");
    expect(getTimeBand("2026-12-01T11:59:00+09:00")).toBe("morning");
    expect(getTimeBand("2026-12-01T12:00:00+09:00")).toBe("day");
    expect(getTimeBand("2026-12-01T14:59:00+09:00")).toBe("day");
    expect(getTimeBand("2026-12-01T15:00:00+09:00")).toBe("evening");
    expect(getTimeBand("2026-12-01T17:59:00+09:00")).toBe("evening");
    expect(getTimeBand("2026-12-01T18:00:00+09:00")).toBe("night");
    expect(getTimeBand(null)).toBe("unknown");
  });
});

describe("boatrace-schedule summaries", () => {
  const sample: BoatRaceScheduleItem[] = [
    makeRace({ id: "r1", venueName: "若松", number: 1, cutoff: "2026-12-01T15:10:00+09:00", tickets: [{ combination: "1-2-3", odds: 10 }] }),
    makeRace({ id: "r2", venueName: "芦屋", number: 2, cutoff: "2026-12-01T09:15:00+09:00", state: "settled", net: 400 }),
    makeRace({ id: "r3", venueName: "芦屋", number: 1, cutoff: "2026-12-01T08:45:00+09:00", state: "settled", net: -200 }),
    makeRace({ id: "r4", venueName: "若松", number: 12, cutoff: "2026-12-01T20:35:00+09:00" }),
  ];

  it("summarizes venues ordered by earliest cutoff", () => {
    const venues = summarizeVenues(sample);
    expect(venues.map((v) => v.venueName)).toEqual(["芦屋", "若松"]);
    expect(venues[0]).toMatchObject({
      venueName: "芦屋",
      count: 2,
      frozenCount: 0,
      settledCount: 2,
      firstCutoff: "2026-12-01T08:45:00+09:00",
      lastCutoff: "2026-12-01T09:15:00+09:00",
    });
    expect(venues[1]).toMatchObject({
      venueName: "若松",
      count: 2,
      frozenCount: 1,
      settledCount: 0,
    });
  });

  it("summarizes time bands", () => {
    const bands = summarizeTimeBands(sample);
    expect(bands.map((b) => [b.band, b.count])).toEqual([
      ["morning", 2],
      ["day", 0],
      ["evening", 1],
      ["night", 1],
    ]);
  });
});

describe("boatrace-schedule filtering and grouping", () => {
  const sample: BoatRaceScheduleItem[] = [
    makeRace({ id: "a1", venueName: "芦屋", number: 1, cutoff: "2026-12-01T08:45:00+09:00", state: "settled", net: 100 }),
    makeRace({ id: "a2", venueName: "芦屋", number: 2, cutoff: "2026-12-01T09:15:00+09:00", state: "scheduled" }),
    makeRace({ id: "b1", venueName: "多摩川", number: 5, cutoff: "2026-12-01T12:30:00+09:00", state: "pending", tickets: [{}] }),
    makeRace({ id: "c1", venueName: "若松", number: 10, cutoff: "2026-12-01T19:40:00+09:00", state: "scheduled" }),
    makeRace({ id: "c2", venueName: "若松", number: 11, cutoff: null, state: "scheduled" }),
  ];

  it("filters by timeBand and hideFinished", () => {
    const morningActive = filterAndSortBoatRaces(sample, {
      venue: "",
      timeBand: "morning",
      raceFilter: "all",
      sigmaFilter: "all",
      raceSort: "time",
      hideFinished: true,
    });
    expect(morningActive.map((r) => r.id)).toEqual(["a2"]);
  });

  it("groups by venue with race number ascending", () => {
    const groups = groupBoatRacesByVenue(sample, "time");
    expect(groups.map((g) => g.venueName)).toEqual(["芦屋", "多摩川", "若松"]);
    expect(groups[0].races.map((r) => r.number)).toEqual([1, 2]);
    expect(groups[2].races.map((r) => r.number)).toEqual([10, 11]);
  });

  it("groups by JST hour with unknown cutoff at the end", () => {
    const groups = groupBoatRacesByHour(sample, "time");
    expect(groups.map((g) => g.label)).toEqual(["08時台", "09時台", "12時台", "19時台", "時刻未取得"]);
    expect(groups[0].races.map((r) => r.id)).toEqual(["a1"]);
    expect(groups[4].races.map((r) => r.id)).toEqual(["c2"]);
  });

  it("reverses hour groups when sortOrder is latest", () => {
    const groups = groupBoatRacesByHour(sample, "latest");
    expect(groups.map((g) => g.label)).toEqual(["19時台", "12時台", "09時台", "08時台", "時刻未取得"]);
  });
});
