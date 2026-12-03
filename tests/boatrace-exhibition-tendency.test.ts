import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRaceFeatures,
  fitConditionalLogit,
  parseBackfillRaces,
  parseSt,
  pearsonCorr,
  predictConditionalLogit,
  runStudy,
  type RawRace,
} from "../scripts/boatrace-exhibition-tendency-study";

function makeRace(id: string, date: string, venue: string, number: number, winnerBoat: number, exF1 = false): RawRace {
  const boats = [1, 2, 3, 4, 5, 6];
  const order = [winnerBoat, ...boats.filter((b) => b !== winnerBoat)];
  return {
    id,
    date,
    venue,
    number,
    racelist: boats.map((boat) => ({
      boat,
      grade: boat === 1 ? "A1" : boat <= 3 ? "A2" : "B1",
      flyingCount: boat === 6 ? 1 : 0,
      avgSt: 0.14 + boat * 0.01,
      nationalWinRate: 7.0 - boat * 0.5,
      localWinRate: 6.8 - boat * 0.5,
      motor2Rate: 40 - boat * 2,
    })),
    beforeinfo: {
      entries: boats.map((boat) => ({
        boat,
        course: boat,
        st: boat === 1 && exF1 ? "F.03" : `.0${boat}`,
        flying: boat === 1 && exF1,
      })),
      times: Object.fromEntries(boats.map((b) => [String(b), 6.7 + b * 0.03])),
      tilts: Object.fromEntries(boats.map((b) => [String(b), b >= 5 ? 0.5 : -0.5])),
    },
    result: {
      status: "official",
      courses: boats.map((boat) => ({
        boat,
        course: boat,
        st: `.1${boat}`,
        flying: false,
      })),
      finishes: order.map((boat, idx) => ({ boat, position: String(idx + 1) })),
      refundBoats: [],
      payouts: { [`${order[0]}-${order[1]}-${order[2]}`]: winnerBoat === 1 ? 1200 : 8500 },
      popularity: { [`${order[0]}-${order[1]}-${order[2]}`]: winnerBoat === 1 ? 3 : 28 },
    },
  };
}

describe("boatrace exhibition tendency study helpers", () => {
  it("parses normal ST, flying ST, and late/missing ST accurately", () => {
    expect(parseSt(".05", false)).toBeCloseTo(0.05, 6);
    expect(parseSt("F.03", true)).toBeCloseTo(-0.03, 6);
    expect(parseSt(".02", true)).toBeCloseTo(-0.02, 6);
    expect(parseSt("L", false)).toBeNull();
    expect(parseSt(null, false)).toBeNull();
  });

  it("computes Pearson correlation correctly", () => {
    expect(pearsonCorr([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 6);
    expect(pearsonCorr([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1, 6);
    expect(pearsonCorr([1, 1, 1], [1, 2, 3])).toBeNull();
  });

  it("fits and predicts 6-boat conditional logit probabilities summing to 1", () => {
    const races = Array.from({ length: 24 }, (_, idx) =>
      makeRace(`r-${idx}`, idx < 12 ? "2026-10-20" : "2026-10-21", "04", (idx % 12) + 1, idx % 3 === 0 ? 2 : 1, idx % 2 === 0),
    );
    const { cleanRaces } = parseBackfillRaces(races);
    expect(cleanRaces).toHaveLength(24);
    const samples = cleanRaces.map((r) => ({
      feats: buildRaceFeatures(r, "exhibition_full"),
      winnerIdx: r.winnerBoat - 1,
    }));
    const model = fitConditionalLogit(samples, 0.05, 80);
    const probs = predictConditionalLogit(model, samples[0].feats);
    expect(probs).toHaveLength(6);
    expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    expect(probs[0]).toBeGreaterThan(probs[5]);
  });

  it("runs end-to-end study on a synthetic backfill directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "turflab-exhibition-study-"));
    try {
      const dates = ["2026-10-20", "2026-10-21", "2026-10-22"];
      for (const d of dates) {
        const races = Array.from({ length: 12 }, (_, idx) =>
          makeRace(`${d}-04-${idx + 1}`, d, "04", idx + 1, idx % 4 === 0 ? 4 : 1, idx % 3 === 0),
        );
        writeFileSync(path.join(dir, `${d}.json`), JSON.stringify({ schemaVersion: "1", date: d, races }), "utf8");
      }
      const report = runStudy(dir, 1);
      expect(report.audit.cleanRaces).toBe(36);
      expect(report.meta.evalDays).toBe(2);
      expect(report.meta.evalRaces).toBe(24);
      expect(report.timeSeriesModels.comparison.exhibition_full.winLogLoss).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
