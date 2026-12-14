import { BOATS, type BoatRecord, type BoatResult } from "./boatrace";
import { topThree } from "./boatrace-b13";
import { extractB13V2Features } from "./boatrace-b13-v2";
import { computeRacePredictability, type B13V4FittedModel } from "./boatrace-b13-v4";
import { gradeFeatures } from "./boatrace-b11";
import { getStandardBenchmarkModels, type BenchmarkModelSpec, type BenchmarkTrainingSample } from "./boatrace-model-benchmark";
import {
  decideStrategy,
  decideUnifiedModel,
  strategyCalibration,
  validateUnifiedModelSpec,
  type BoatTicketType,
  type PreCutoffOddsByType,
  type SelectedBet,
  type StrategyDecision,
  type StrategyForecast,
  type StrategySpec,
  type UnifiedModelDecision,
  type UnifiedModelSpec,
} from "./boatrace-strategy";
import { simulateBoatBankroll, type BankrollBet } from "./boatrace-bankroll";

export type ResultHistory = ReadonlyMap<string, readonly BoatResult[]>;
const before = (a: string | null | undefined, b: string) => Boolean(a && Date.parse(a) < Date.parse(b));
export function resultAt(results: readonly BoatResult[], at = "9999-01-01T00:00:00Z") {
  return [...results].filter((r) => before(r.evidence.fetchedAt, at))
    .sort((a, b) => Date.parse(b.evidence.fetchedAt) - Date.parse(a.evidence.fetchedAt))[0];
}
function safeRace(r: BoatRecord, at: string): BoatRecord {
  // A model cannot read the target's result or a late replacement exhibition/freeze.
  const { freeze, exhibition, ...program } = r;
  delete program.result;
  return { ...program, ...(freeze && before(freeze.frozenAt, at) ? { freeze } : {}),
    ...(exhibition && before(exhibition.evidence?.fetchedAt, at) ? { exhibition } : {}) };
}
function outcome(f: StrategyForecast, result: BoatResult | undefined) {
  if (result && !(Date.parse(result.evidence.fetchedAt) > Date.parse(f.at))) return null;
  if (!result || (result.status === "official" && !Object.keys(result.payouts).length && !result.special)) return null;
  if (!f.tickets.length) return null;
  const unit = 200 / f.tickets.length;
  let payout = 0, refund = 0;
  for (const t of f.tickets) {
    if (result.status === "void" || t.split("-").some((b) => result.refundBoats.includes(Number(b)))) refund += unit;
    else payout += ((result.payouts[t] ?? 0) + (result.special && !result.special.winning.includes(t) ? result.special.per100 : 0)) * unit / 100;
  }
  const order = topThree({ result } as BoatRecord)?.join("-") ?? null;
  const hit = Boolean(order && f.tickets.includes(order) && result.status === "official" && !result.special &&
    !order.split("-").some((b) => result.refundBoats.includes(Number(b))));
  return { payout, refund, net: payout + refund - 200, hit, order,
    normal: result.status === "official" && !result.special && !result.refundBoats.length && order !== null };
}
export interface ForecastBuildOptions {
  from?: string;
  to?: string;
  /** Forward capture: use actual now and only races within the 3-minute capture window. */
  captureAt?: string;
  historical?: readonly StrategyForecast[];
  models?: readonly BenchmarkModelSpec[];
  progress?: (date: string, training: number, forecasts: number) => void;
}
/** Daily expanding-window fitting; all model and selection labels were observed before the day began. */
export function buildStrategyForecasts(races: readonly BoatRecord[], results: ResultHistory, options: ForecastBuildOptions = {}) {
  const sorted = [...races].sort((a, b) => a.date.localeCompare(b.date) || (a.cutoff ?? "").localeCompare(b.cutoff ?? "") || a.id.localeCompare(b.id));
  if (new Set(sorted.map((r) => r.id)).size !== sorted.length) throw new Error("Duplicate input race ID");
  const dates = [...new Set(sorted.map((r) => r.date))];
  const specs = options.models ?? getStandardBenchmarkModels();
  const from = options.from ?? dates[Math.min(7, dates.length - 1)] ?? "9999";
  const forecasts: StrategyForecast[] = [];
  const history = [...(options.historical ?? [])];
  const audit: { date: string; training: number; candidates: number; unavailable: Record<string, number> }[] = [];
  for (const date of dates) {
    if (date < from || (options.to && date > options.to)) continue;
    const asOf = `${date}T00:00:00+09:00`;
    const training: BenchmarkTrainingSample[] = [];
    for (const r of sorted) {
      if (r.date >= date) break;
      if (!r.cutoff || !before(r.program.fetchedAt, r.cutoff)) continue;
      const result = resultAt(results.get(r.id) ?? [], asOf);
      if (result && !(Date.parse(result.evidence.fetchedAt) > Date.parse(r.cutoff))) continue;
      const order = result && topThree({ ...r, result });
      if (!order) continue;
      const race = safeRace(r, r.cutoff);
      training.push({ race, features: extractB13V2Features(race, { preCutoffExhibitionOnly: true }), order });
    }
    const fitted = new Map(specs.map((s) => [s.id, training.length ? s.fit(training) : null]));
    const v4spec = specs.find((s) => s.id === "B13v4");
    const v4 = fitted.get("B13v4") as B13V4FittedModel | null | undefined;
    const day = { date, training: training.length, candidates: 0, unavailable: {} as Record<string, number> };
    // Selection learning uses earlier out-of-sample predictions, not fitted training accuracy.
    const known = history.filter((f) => f.date < date).flatMap((f) => {
      const o = outcome(f, resultAt(results.get(f.raceId) ?? [], asOf));
      return o?.normal ? [{ f, hit: Number(o.hit) }] : [];
    });
    const counts = new Map<string, { n: number; h: number }>();
    for (const { f, hit } of known) for (const key of [f.modelId, ...f.conditions.map((c) => `${f.modelId}|${c}`)]) {
      const count = counts.get(key) ?? { n: 0, h: 0 }; count.n++; count.h += hit; counts.set(key, count);
    }
    for (const original of sorted.filter((r) => r.date === date)) {
      if (!original.cutoff || !before(original.program.fetchedAt, original.cutoff)) continue;
      const cutoffMs = Date.parse(original.cutoff);
      const at = options.captureAt ?? new Date(cutoffMs - 1).toISOString();
      if (options.captureAt && (cutoffMs <= Date.parse(at) || cutoffMs - Date.parse(at) > 180_000 || !before(original.program.fetchedAt, at))) continue;
      const race = safeRace(original, at);
      const features = extractB13V2Features(race, { preCutoffExhibitionOnly: true });
      const vd = v4spec && v4 ? v4spec.predict(v4, race, features)?.distribution : null;
      const assessment = vd ? computeRacePredictability(race, features, vd, v4?.venueStats.venueB1Diff[race.venue] ?? 0) : null;
      const sigma = gradeFeatures(BOATS.map((b) => race.entries.find((e) => e.boat === b)?.grade_original)).sigma;
      const conditions = [`venue:${race.venue}`, `boat1:${race.entries.find((e) => e.boat === 1)?.grade_original ?? "missing"}`,
        `exhibition:${features.hasCompleteExhibition ? "complete" : "missing"}`,
        `sigma:${sigma === null ? "missing" : sigma <= 0.5 ? "small" : sigma < 1 ? "medium" : "large"}`,
        `scenario:${assessment?.exScenario ?? "unknown"}`];
      day.candidates++;
      for (const spec of specs) {
        const model = fitted.get(spec.id);
        const prediction = model == null ? null : spec.predict(model, race, features);
        if (!prediction) { day.unavailable[spec.id] = (day.unavailable[spec.id] ?? 0) + 1; continue; }
        const tickets = [...(prediction.tickets ?? prediction.distribution.slice(0, 2).map((d) => d.combination))];
        const probabilistic = spec.role !== "baseline" || spec.id === "B13";
        const probability = probabilistic ? prediction.distribution.filter((d) => tickets.includes(d.combination)).reduce((s, d) => s + d.probability, 0) : null;
        const peers = counts.get(spec.id);
        const base = peers?.n ? peers.h / peers.n : probability ?? 0.1;
        // Fixed strata + 30-race shrinkage; these coefficients are not tuned on the evaluation day.
        const adjustments = conditions.map((c) => {
          const group = counts.get(`${spec.id}|${c}`);
          return ((group?.h ?? 0) + 30 * base) / ((group?.n ?? 0) + 30) - base;
        });
        const modelScore = (probability ?? base) + adjustments.reduce((s, n) => s + n, 0) / conditions.length;
        const f: StrategyForecast = { raceId: race.id, date, cutoff: original.cutoff, at, modelId: spec.id, tickets,
          probability, distribution: probabilistic ? [...prediction.distribution] : null,
          existingScore: assessment?.score ?? 0, existingAllowed: assessment?.recommended ?? false,
          modelScore, nativeAllowed: !prediction.skipped, conditions };
        forecasts.push(f);
      }
    }
    history.push(...forecasts.filter((f) => f.date === date));
    audit.push(day);
    options.progress?.(date, training.length, forecasts.filter((f) => f.date === date).length);
  }
  return { forecasts, audit };
}

/** Frozen decisions can be supplied for prospective reports: never reselect from later results. */
export function evaluateStrategies(forecasts: readonly StrategyForecast[], results: ResultHistory, specs: readonly StrategySpec[],
  options: { from?: string; to?: string; frozen?: readonly StrategyDecision[] } = {}) {
  const selectedForecasts = forecasts.filter((f) => (!options.from || f.date >= options.from) && (!options.to || f.date <= options.to));
  const decisions: StrategyDecision[] = [];
  const frozen = options.frozen && new Map(options.frozen.map((d) => [`${d.strategyId}|${d.raceId}`, d]));
  const reports = specs.map((spec) => {
    const fs = selectedForecasts.filter((f) => f.modelId === spec.modelId).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.raceId.localeCompare(b.raceId));
    const calibration = new Map<string, number[]>();
    const ds = fs.map((f) => {
      // Validate even frozen forecasts; frozen selection must never permit a late/invalid order.
      if (frozen) decideStrategy(spec, f, []);
      if (!frozen && !calibration.has(f.date)) calibration.set(f.date, strategyCalibration(spec, f.date, forecasts));
      const d = frozen ? frozen.get(`${spec.id}|${f.raceId}`) : decideStrategy(spec, f, [], 30, calibration.get(f.date));
      if (!d || d.at !== f.at || d.strategyId !== spec.id || d.raceId !== f.raceId) throw new Error("Missing/mismatched frozen decision");
      return d;
    });
    decisions.push(...ds);
    const betFor = (f: StrategyForecast): BankrollBet => ({ raceId: f.raceId, boughtAt: f.at,
      tickets: f.tickets, stakePerTicket: 200 / f.tickets.length,
      results: (results.get(f.raceId) ?? []).filter((r) => Date.parse(r.evidence.fetchedAt) > Date.parse(f.at)) });
    const planned = fs.filter((_, i) => ds[i].buy);
    const bankroll = simulateBoatBankroll(planned.map(betFor), spec.initial);
    const funded = new Set(bankroll.ledger.filter((l) => l.kind === "purchase").map((l) => l.raceId));
    const actual = fs.filter((f) => funded.has(f.raceId));
    const skipped = fs.filter((f) => !funded.has(f.raceId));
    const reasons: Record<string, number> = {};
    for (const d of ds) { const reason = d.buy && !funded.has(d.raceId) ? "insufficient-bankroll" : d.reason; reasons[reason] = (reasons[reason] ?? 0) + 1; }
    return { spec, candidates: fs.length, buyRate: fs.length ? bankroll.purchased / fs.length : null, reasons, bankroll,
      performance: summarizeStrategy(actual, results),
      skipped: summarizeStrategy(skipped, results),
      unavailableCounterfactual: skipped.filter((f) => !f.tickets.length).length };
  });
  return { reports, decisions, agreement: agreementSummary(selectedForecasts, results) };
}

function wilson(hits: number, n: number): [number, number] | null {
  if (!n) return null;
  const z = 1.959963984540054, p = hits / n, denominator = 1 + z * z / n;
  const middle = (p + z * z / (2 * n)) / denominator;
  const half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator;
  return [middle - half, middle + half];
}
export function summarizeStrategy(forecasts: readonly StrategyForecast[], results: ResultHistory) {
  const settled = forecasts.flatMap((f) => { const o = outcome(f, resultAt(results.get(f.raceId) ?? [])); return o ? [{ f, ...o }] : []; });
  const normal = settled.filter((s) => s.normal);
  const hits = normal.filter((s) => s.hit).length;
  const payouts = settled.map((s) => s.payout).sort((a, b) => b - a);
  const stake = settled.length * 200, payout = payouts.reduce((s, p) => s + p, 0), refund = settled.reduce((s, p) => s + p.refund, 0);
  let consecutive = 0, maxLosingStreak = 0;
  for (const s of settled) { if (!s.normal) continue; consecutive = s.hit ? 0 : consecutive + 1; maxLosingStreak = Math.max(maxLosingStreak, consecutive); }
  const days = [...new Set(settled.map((s) => s.f.date))].sort().map((date) => {
    const rows = settled.filter((s) => s.f.date === date);
    return { date, races: rows.length, net: rows.reduce((s, r) => s + r.net, 0), stake: rows.length * 200 };
  });
  // Deterministic day-block bootstrap: intervals describe observed days, not a profitability guarantee.
  let seed = 20261204;
  const boot: number[] = [];
  if (days.length >= 2) for (let i = 0; i < 1000; i++) {
    let n = 0, st = 0;
    for (let j = 0; j < days.length; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const d = days[Math.floor(seed / 0x1_0000_0000 * days.length)]; n += d.net; st += d.stake;
    }
    boot.push(1 + n / st);
  }
  boot.sort((a, b) => a - b);
  const probabilityRows = normal.filter((s) => s.f.probability !== null);
  const calibration = Array.from({ length: 10 }, (_, bin) => {
    const rows = probabilityRows.filter((s) => Math.min(9, Math.floor(s.f.probability! * 10)) === bin);
    const h = rows.filter((s) => s.hit).length;
    return { lower: bin / 10, upper: (bin + 1) / 10, count: rows.length,
      predicted: rows.length ? rows.reduce((s, r) => s + r.f.probability!, 0) / rows.length : null,
      observed: rows.length ? h / rows.length : null, hitRate95: wilson(h, rows.length) };
  });
  const probabilityCount = probabilityRows.length;
  const logLoss = probabilityCount ? -probabilityRows.reduce((s, r) => s + Math.log(Math.max(1e-15,
    r.f.distribution?.find((d) => d.combination === r.order)?.probability ?? 0)), 0) / probabilityCount : null;
  const conditions = [...new Set(forecasts.flatMap((f) => f.conditions))].sort().map((condition) => {
    const rows = settled.filter((s) => s.f.conditions.includes(condition));
    const finished = rows.filter((s) => s.normal), h = finished.filter((s) => s.hit).length;
    return { condition, settled: rows.length, normal: finished.length, hits: h,
      hitRate95: wilson(h, finished.length), net: rows.reduce((s, r) => s + r.net, 0),
      roi: rows.length ? rows.reduce((s, r) => s + r.payout + r.refund, 0) / (rows.length * 200) : null };
  });
  return { evaluated: forecasts.length, settled: settled.length, pending: forecasts.length - settled.length,
    normal: normal.length, hits, hitRate: normal.length ? hits / normal.length : null, hitRate95: wilson(hits, normal.length),
    stake, payout, refund, net: payout + refund - stake, roi: stake ? (payout + refund) / stake : null,
    roiDayBootstrap95: boot.length ? [boot[24], boot[974]] : null,
    maxLosingStreak, daily: days, positiveDays: days.filter((d) => d.net > 0).length,
    largestPayoutShare: payout ? (payouts[0] ?? 0) / payout : null,
    topFivePayoutShare: payout ? payouts.slice(0, 5).reduce((s, p) => s + p, 0) / payout : null,
    netWithoutLargestPayout: payout + refund - stake - (payouts[0] ?? 0),
    probabilityCount, logLoss, brier: probabilityCount ? probabilityRows.reduce((s, r) => s + (r.f.probability! - Number(r.hit)) ** 2, 0) / probabilityCount : null,
    calibration, conditions };
}
function agreementSummary(forecasts: readonly StrategyForecast[], results: ResultHistory) {
  const modelIds = [...new Set(forecasts.map((f) => f.modelId))];
  const index = new Map(forecasts.map((f) => [`${f.modelId}|${f.raceId}`, f]));
  return modelIds.flatMap((a, i) => modelIds.slice(i + 1).map((b) => {
    const groups = [0, 1, 2].map((overlap) => ({ overlap, count: 0, hitsA: 0, hitsB: 0 }));
    for (const f of forecasts.filter((f) => f.modelId === a)) {
      const other = index.get(`${b}|${f.raceId}`);
      if (!other || !f.tickets.length || !other.tickets.length) continue;
      const x = outcome(f, resultAt(results.get(f.raceId) ?? [])), y = outcome(other, resultAt(results.get(f.raceId) ?? []));
      if (!x?.normal || !y?.normal) continue;
      const g = groups[f.tickets.filter((t) => other.tickets.includes(t)).length];
      g.count++; g.hitsA += Number(x.hit); g.hitsB += Number(y.hit);
    }
    return { a, b, groups: groups.map((g) => ({ ...g, hitRateA: g.count ? g.hitsA / g.count : null,
      hitRateB: g.count ? g.hitsB / g.count : null, hitRateA95: wilson(g.hitsA, g.count), hitRateB95: wilson(g.hitsB, g.count) })) };
  }));
}

function resolveBetPayoutMap(result: BoatResult, ticketType: BoatTicketType): Readonly<Record<string, number>> | undefined {
  if (ticketType === "trifecta") return result.payouts;
  return result.researchPayouts?.[ticketType];
}

function settleSelectedBets(bets: readonly SelectedBet[], result: BoatResult | undefined, boughtAt: string) {
  if (!result || Date.parse(result.evidence.fetchedAt) <= Date.parse(boughtAt)) return null;
  if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) return null;
  if (result.status === "official" && !result.special &&
      bets.some((b) => b.ticketType !== "trifecta" && !resolveBetPayoutMap(result, b.ticketType))) {
    return { status: "missing-evidence" as const };
  }
  let payout = 0;
  let refund = 0;
  let hit = false;
  for (const bet of bets) {
    if (result.status === "void" || bet.combination.split("-").some((b) => result.refundBoats.includes(Number(b)))) {
      refund += bet.stakeYen;
    } else {
      const map = resolveBetPayoutMap(result, bet.ticketType);
      const per100 = (map?.[bet.combination] ?? 0) +
        (bet.ticketType === "trifecta" && result.special && !result.special.winning.includes(bet.combination) ? result.special.per100 : 0);
      if (per100 > 0 && !result.special) hit = true;
      payout += per100 * bet.stakeYen / 100;
    }
  }
  return {
    status: "settled" as const,
    payout,
    refund,
    hit,
    normal: result.status === "official" && !result.special && !result.refundBoats.length,
  };
}

export interface UnifiedEvaluationOptions {
  from?: string;
  to?: string;
  oddsByRace?: ReadonlyMap<string, PreCutoffOddsByType>;
}

/** Evaluate UnifiedModelSpec (selection + prediction + variable-stake/multi-ticket betting). */
export function evaluateUnifiedModels(
  forecasts: readonly StrategyForecast[],
  results: ResultHistory,
  specs: readonly UnifiedModelSpec[],
  options: UnifiedEvaluationOptions = {},
) {
  const selectedForecasts = forecasts.filter(
    (f) => (!options.from || f.date >= options.from) && (!options.to || f.date <= options.to),
  );
  const decisions: UnifiedModelDecision[] = [];
  const reports = specs.map((spec) => {
    validateUnifiedModelSpec(spec);
    const fs = selectedForecasts
      .filter((f) => f.modelId === spec.prediction.baseModelId)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.raceId.localeCompare(b.raceId));
    const calibration = new Map<string, number[]>();
    const legacyProxy: StrategySpec = {
      id: spec.id,
      version: "boat-strategy-v1",
      modelId: spec.prediction.baseModelId,
      selection: spec.selection.mode === "ev-only" ? "none" : spec.selection.mode,
      targetRate: spec.selection.targetRate ?? 100,
      initial: spec.initialBankroll,
      cost: 200,
      gates: spec.selection.gates,
    };
    let cash = spec.initialBankroll;
    let stake = 0;
    let payout = 0;
    let refund = 0;
    let pending = 0;
    let purchased = 0;
    let settled = 0;
    let normal = 0;
    let hits = 0;
    let insufficient = 0;
    let missingEvidence = 0;
    let peak = cash;
    let maxDrawdown = 0;
    const reasons: Record<string, number> = {};

    for (const f of fs) {
      if (!calibration.has(f.date)) calibration.set(f.date, strategyCalibration(legacyProxy, f.date, forecasts));
      const d = decideUnifiedModel(spec, f, {
        calibration: calibration.get(f.date),
        odds: options.oddsByRace?.get(f.raceId),
        bankrollYen: cash,
      });
      decisions.push(d);
      if (!d.buy) {
        reasons[d.reason] = (reasons[d.reason] ?? 0) + 1;
        continue;
      }
      if (cash < d.totalStakeYen) {
        insufficient++;
        reasons["insufficient-bankroll"] = (reasons["insufficient-bankroll"] ?? 0) + 1;
        continue;
      }
      reasons[d.reason] = (reasons[d.reason] ?? 0) + 1;
      cash -= d.totalStakeYen;
      stake += d.totalStakeYen;
      purchased++;
      const res = resultAt(results.get(f.raceId) ?? []);
      const s = settleSelectedBets(d.bets, res, f.at);
      if (!s) {
        pending += d.totalStakeYen;
      } else if (s.status === "missing-evidence") {
        missingEvidence++;
        pending += d.totalStakeYen;
      } else {
        settled++;
        payout += s.payout;
        refund += s.refund;
        cash += s.payout + s.refund;
        if (s.normal) {
          normal++;
          if (s.hit) hits++;
        }
      }
      const equity = cash + pending;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.max(maxDrawdown, peak - equity);
    }

    return {
      spec,
      candidates: fs.length,
      purchased,
      buyRate: fs.length ? purchased / fs.length : null,
      settled,
      pending: purchased - settled,
      missingEvidence,
      insufficient,
      normal,
      hits,
      hitRate: normal ? hits / normal : null,
      stake,
      payout,
      refund,
      net: cash + pending - spec.initialBankroll,
      roi: stake > 0 ? (payout + refund) / stake : null,
      cash,
      maxDrawdown,
      reasons,
    };
  });
  return { reports, decisions };
}
