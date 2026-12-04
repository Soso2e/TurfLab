import { describe, expect, it } from "vitest";
import { BOATS, type BoatRecord } from "../packages/shared/src/boatrace";
import { extractB13V2Features } from "../packages/shared/src/boatrace-b13-v2";
import {
  computeRacePredictability,
  ensembleDistributions,
  fitB13V4,
  pickHeadFixedTop2,
  predictB13V4,
} from "../packages/shared/src/boatrace-b13-v4";

function makeRace(id: string, date: string, venue: string, order: [number, number, number], opts?: { withEx?: boolean }): BoatRecord {
  const withEx = opts?.withEx ?? true;
  return {
    id,
    date,
    venue,
    venueName: venue,
    number: 1,
    cutoff: `${date}T15:00:00+09:00`,
    program: { url: "u", fetchedAt: `${date}T12:00:00+09:00` },
    entries: BOATS.map((b) => ({ boat: b, name: `R${b}`, grade_original: b === 1 ? "A1" : "B1" })),
    ...(withEx
      ? {
          exhibition: {
            evidence: { url: "u", fetchedAt: `${date}T14:50:00+09:00` },
            entries: BOATS.map((b) => ({ boat: b, course: b, st: ".12", flying: false })),
            times: Object.fromEntries(BOATS.map((b) => [b, 6.7 + b * 0.02])),
            tilts: Object.fromEntries(BOATS.map((b) => [b, 0])),
          },
        }
      : {}),
    result: {
      evidence: { url: "u", fetchedAt: `${date}T16:00:00+09:00` },
      status: "official",
      payouts: { [order.join("-")]: 1200 },
      refundBoats: [],
      courses: BOATS.map((b) => ({ boat: b, course: b, st: ".12", flying: false })),
      finishes: [
        { boat: order[0], position: "1" },
        { boat: order[1], position: "2" },
        { boat: order[2], position: "3" },
        { boat: 4, position: "4" },
        { boat: 5, position: "5" },
        { boat: 6, position: "6" },
      ],
    },
  };
}

describe("B13v4 stage-specific & interaction Plackett-Luce", () => {
  it("fits deterministically, normalizes 120 trifecta outcomes, and falls back cleanly without exhibition", () => {
    const r1 = makeRace("r1", "2026-11-20", "24", [1, 2, 3]);
    const r2 = makeRace("r2", "2026-11-20", "02", [4, 5, 6]);
    const r3 = makeRace("r3", "2026-11-20", "24", [1, 3, 2]);

    const samples = [
      { race: r1, features: extractB13V2Features(r1), order: [1, 2, 3] },
      { race: r2, features: extractB13V2Features(r2), order: [4, 5, 6] },
      { race: r3, features: extractB13V2Features(r3), order: [1, 3, 2] },
    ];
    const model = fitB13V4(samples)!;
    expect(model).not.toBeNull();
    expect(model.venueStats.venueB1Diff["24"]).toBeGreaterThan(model.venueStats.venueB1Diff["02"]);

    const pred = predictB13V4(model, r1, extractB13V2Features(r1));
    expect(pred.distribution).toHaveLength(120);
    expect(pred.distribution.reduce((a, b) => a + b.probability, 0)).toBeCloseTo(1, 10);
    expect(predictB13V4(model, r1, extractB13V2Features(r1))).toEqual(pred);

    const noExRace = makeRace("r4", "2026-11-21", "24", [1, 2, 3], { withEx: false });
    const predNoEx = predictB13V4(model, noExRace, extractB13V2Features(noExRace));
    expect(predNoEx.distribution).toHaveLength(120);
    expect(predNoEx.distribution.reduce((a, b) => a + b.probability, 0)).toBeCloseTo(1, 10);

    const headFixed = pickHeadFixedTop2(pred.distribution);
    expect(headFixed).toHaveLength(2);
    expect(headFixed[0][0]).toBe(headFixed[1][0]);

    const ens = ensembleDistributions(pred.distribution, predNoEx.distribution, 0.5);
    expect(ens).toHaveLength(120);
    expect(ens.reduce((a, b) => a + b.probability, 0)).toBeCloseTo(1, 10);

    const sel = computeRacePredictability(r1, extractB13V2Features(r1), pred.distribution, 1.0);
    expect(sel.reasons).toContain("高イン場");
    expect(typeof sel.recommended).toBe("boolean");
  });
});
