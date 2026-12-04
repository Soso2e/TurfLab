import type { BoatResult } from "./boatrace";

export interface BankrollBet {
  raceId: string;
  boughtAt: string;
  tickets: readonly string[];
  stakePerTicket: number;
  results: readonly BoatResult[];
}

/** Replay cash movements, retaining pending stakes and applying correction deltas. */
export function simulateBoatBankroll(bets: readonly BankrollBet[], initial = 100_000) {
  if (!Number.isSafeInteger(initial) || initial < 0) throw new Error("Invalid initial bankroll");
  const ids = new Set<string>();
  type Event = { at: number; bet: BankrollBet; result?: BoatResult };
  const events: Event[] = [];
  for (const bet of bets) {
    if (ids.has(bet.raceId)) throw new Error("Duplicate race ID");
    ids.add(bet.raceId);
    const at = Date.parse(bet.boughtAt);
    if (!Number.isFinite(at) || !Number.isSafeInteger(bet.stakePerTicket) || bet.stakePerTicket <= 0 ||
      !bet.tickets.length || new Set(bet.tickets).size !== bet.tickets.length ||
      bet.tickets.some((t) => !/^[1-6]-[1-6]-[1-6]$/.test(t) || new Set(t.split("-")).size !== 3))
      throw new Error("Invalid bet");
    events.push({ at, bet });
    const seen = new Set<string>();
    for (const result of bet.results) {
      const when = Date.parse(result.evidence.fetchedAt);
      if (!Number.isFinite(when) || when <= at) throw new Error("Invalid result availability time");
      // Incomplete official payouts remain pending until a later complete observation.
      if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) continue;
      const key = JSON.stringify(result);
      if (seen.has(key)) continue;
      seen.add(key);
      if (Object.values(result.payouts).some((v) => !Number.isFinite(v) || v < 0) ||
          (result.special && (!Number.isFinite(result.special.per100) || result.special.per100 < 0)))
        throw new Error("Invalid payout");
      events.push({ at: when, bet, result });
    }
  }
  // A payout fetched at the same instant as a purchase is available first.
  events.sort((a, b) => a.at - b.at || Number(!a.result) - Number(!b.result) || a.bet.raceId.localeCompare(b.bet.raceId));
  let cash = initial, pending = 0, stake = 0, payout = 0, refund = 0, purchased = 0, insufficient = 0;
  let peak = initial, maxDrawdown = 0, minCash = initial;
  let firstInsufficient: string | null = null;
  const ledger: { at: string; raceId: string; kind: string; delta: number; cash: number; pending: number; equity: number }[] = [];
  const positions = new Map<string, { paid: number; returned: number; hit: boolean; settled: boolean }>();
  for (const event of events) {
    const { bet, result } = event;
    const cost = bet.tickets.length * bet.stakePerTicket;
    let delta: number;
    if (!result) {
      if (cash < cost) {
        insufficient++;
        firstInsufficient ??= new Date(event.at).toISOString();
        continue;
      }
      cash -= cost; stake += cost; pending += cost; purchased++;
      positions.set(bet.raceId, { paid: 0, returned: 0, hit: false, settled: false });
      delta = -cost;
    } else {
      const position = positions.get(bet.raceId);
      if (!position) continue; // Never receive payouts for unaffordable bets.
      let paid = 0, returned = 0;
      for (const ticket of bet.tickets) {
        if (result.status === "void" || ticket.split("-").some((b) => result.refundBoats.includes(Number(b)))) {
          returned += bet.stakePerTicket;
        } else {
          paid += ((result.payouts[ticket] ?? 0) +
            (result.special && !result.special.winning.includes(ticket) ? result.special.per100 : 0)) * bet.stakePerTicket / 100;
        }
      }
      delta = paid + returned - position.paid - position.returned;
      cash += delta; payout += paid - position.paid; refund += returned - position.returned;
      if (!position.settled) pending -= cost;
      positions.set(bet.raceId, { paid, returned, hit: paid > 0 && !result.special, settled: true });
    }
    const equity = cash + pending;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    minCash = Math.min(minCash, cash);
    ledger.push({ at: new Date(event.at).toISOString(), raceId: bet.raceId,
      kind: result ? "settlement" : "purchase", delta, cash, pending, equity });
  }
  const settled = [...positions.values()].filter((p) => p.settled);
  return { initial, candidates: bets.length, purchased, insufficient, firstInsufficient,
    settled: settled.length, hits: settled.filter((p) => p.hit).length,
    stake, payout, refund, pending, cash, equity: cash + pending,
    net: cash + pending - initial, roi: stake > 0 ? (payout + refund) / stake : null,
    minCash, maxDrawdown, ledger };
}
