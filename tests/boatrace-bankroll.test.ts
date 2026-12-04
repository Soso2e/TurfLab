import { describe, expect, it } from "vitest";
import type { BoatResult } from "../packages/shared/src/boatrace";
import { simulateBoatBankroll, type BankrollBet } from "../packages/shared/src/boatrace-bankroll";

function result(at: string, payout = 0): BoatResult {
  return { evidence: { url: "https://example.invalid", fetchedAt: at }, status: "official",
    payouts: { "1-2-3": payout }, refundBoats: [], courses: [], finishes: [] };
}
function bet(id: string, at: string, results: BoatResult[] = []): BankrollBet {
  return { raceId: id, boughtAt: at, tickets: ["1-2-3", "1-3-2"], stakePerTicket: 100, results };
}
const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00+09:00`;

describe("funded boat replay", () => {
  it("reserves pending stakes, cannot spend future payouts, and can resume after settlement", () => {
    const s = simulateBoatBankroll([
      bet("a", at(10), [result(at(12), 500)]), bet("b", at(11), [result(at(12), 9_000)]),
      bet("c", at(13), [result(at(14), 0)]),
    ], 200);
    expect(s).toMatchObject({ purchased: 2, insufficient: 1, stake: 400, payout: 500, pending: 0, cash: 300, net: 100 });
    expect(s.ledger.every((e) => e.cash >= 0)).toBe(true);
    expect(s.maxDrawdown).toBe(200);
  });
  it("leaves races with missing results pending instead of silently dropping their cost", () => {
    expect(simulateBoatBankroll([bet("a", at(10))], 500)).toMatchObject({ cash: 300, pending: 200, net: 0 });
  });
  it("deduplicates observations and applies correction deltas, including refunds", () => {
    const first = result(at(11), 500), corrected = result(at(12), 300);
    corrected.refundBoats = [3];
    const s = simulateBoatBankroll([bet("a", at(10), [corrected, first, first])], 200);
    expect(s).toMatchObject({ cash: 200, payout: 0, refund: 200, pending: 0, settled: 1, hits: 0 });
  });
  it("credits same-instant settlements before purchases", () => {
    const s = simulateBoatBankroll([bet("a", at(10), [result(at(11), 200)]), bet("b", at(11))], 200);
    expect(s).toMatchObject({ purchased: 2, insufficient: 0, cash: 0, pending: 200 });
  });
  it("handles void races and official special payments", () => {
    const voided = result(at(11)); voided.status = "void";
    const special = result(at(13), 0); special.special = { per100: 70, winning: [] };
    expect(simulateBoatBankroll([bet("a", at(10), [voided]), bet("b", at(12), [special])], 200))
      .toMatchObject({ cash: 140, refund: 200, payout: 140, net: -60 });
  });
  it("rejects duplicate purchases, invalid tickets, and results predating purchase", () => {
    expect(() => simulateBoatBankroll([bet("a", at(10)), bet("a", at(11))])).toThrow("Duplicate");
    expect(() => simulateBoatBankroll([{ ...bet("a", at(10)), tickets: ["1-1-2"] }])).toThrow("Invalid bet");
    expect(() => simulateBoatBankroll([bet("a", at(10), [result(at(9))])])).toThrow("availability");
  });
});
