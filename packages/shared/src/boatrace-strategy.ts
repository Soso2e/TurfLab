/** Research only. Prediction, ticket construction, selection and funding have separate identities. */
export const STRATEGY_VERSION = "boat-strategy-v1";
export const TARGET_RATES = [100, 75, 50, 30, 20, 10] as const;
/** Pre-cutoff observable gates. No results, late exhibition, or bankroll state are referenced. */
export type StrategyGate =
  | { kind: "exclude-cutoff-hour-jst"; hours: readonly number[] }
  | { kind: "require-cutoff-hour-jst"; hours: readonly number[] }
  | { kind: "require-condition"; condition: string }
  | { kind: "exclude-condition"; condition: string };
export interface StrategySpec {
  id: string;
  version: typeof STRATEGY_VERSION;
  modelId: string;
  selection: "none" | "existing" | "model";
  targetRate: number;
  initial: number;
  cost: 200;
  /** Additional pre-cutoff gates; blocked forecasts are reported as gate-blocked without purchase. */
  gates?: readonly StrategyGate[];
}
/** No results, post-cutoff observations or bankroll state are passed to selection. */
export interface StrategyForecast {
  raceId: string;
  date: string;
  cutoff: string;
  at: string;
  modelId: string;
  tickets: string[];
  probability: number | null;
  distribution: { combination: string; probability: number }[] | null;
  existingScore: number;
  existingAllowed: boolean;
  modelScore: number;
  nativeAllowed: boolean;
  conditions: string[];
}
export interface StrategyDecision {
  strategyId: string;
  raceId: string;
  at: string;
  buy: boolean;
  reason: "selected" | "native-skip" | "no-tickets" | "existing-gate" | "threshold-warmup" | "below-threshold" | "gate-blocked";
  score: number;
  threshold: number | null;
  calibrationCount: number;
}
export function strategySpecs(modelIds: readonly string[]): StrategySpec[] {
  if (new Set(modelIds).size !== modelIds.length) throw new Error("Duplicate model ID");
  return modelIds.flatMap((modelId) => ([
    { selection: "none" as const, targetRate: 100 },
    ...(["existing", "model"] as const).flatMap((selection) => TARGET_RATES.map((targetRate) => ({ selection, targetRate }))),
  ]).map((p) => ({ id: `${modelId}/${p.selection}/${p.targetRate}`, version: STRATEGY_VERSION,
    modelId, ...p, initial: 100_000, cost: 200 as const })));
}
/** Extracted JST hour from a cutoff ISO string (requires +09:00 offset). Returns null if the offset is missing. */
function cutoffHourJst(cutoff: string): number | null {
  const m = /T(\d{2}):\d{2}:\d{2}\+09:00$/.exec(cutoff);
  return m ? Number(m[1]) : null;
}
/** Check pre-cutoff gates; returns true when all gates permit the forecast. */
export function passesStrategyGates(forecast: StrategyForecast, gates: readonly StrategyGate[] | undefined): boolean {
  if (!gates || gates.length === 0) return true;
  for (const g of gates) {
    if (g.kind === "exclude-cutoff-hour-jst") {
      const h = cutoffHourJst(forecast.cutoff);
      if (h === null || g.hours.includes(h)) return false;
    } else if (g.kind === "require-cutoff-hour-jst") {
      const h = cutoffHourJst(forecast.cutoff);
      if (h === null || !g.hours.includes(h)) return false;
    } else if (g.kind === "require-condition") {
      if (!forecast.conditions.includes(g.condition)) return false;
    } else if (g.kind === "exclude-condition") {
      if (forecast.conditions.includes(g.condition)) return false;
    }
  }
  return true;
}
/** Candidate strategies derived from archive-v4 residual analysis; non-overlapping IDs with strategySpecs(). */
export function candidateSpecs(): StrategySpec[] {
  const noon = { kind: "exclude-cutoff-hour-jst", hours: [11, 12, 13, 14] } as const;
  const afternoon = { kind: "require-cutoff-hour-jst", hours: [15, 16, 17] } as const;
  const inDominant = { kind: "require-condition", condition: "scenario:in_dominant" } as const;
  const excludeSigmaLarge = { kind: "exclude-condition", condition: "sigma:large" } as const;
  const base = (id: string, modelId: string, selection: StrategySpec["selection"], targetRate: number, gates: readonly StrategyGate[]): StrategySpec =>
    ({ id, version: STRATEGY_VERSION, modelId, selection, targetRate, initial: 100_000, cost: 200, gates });
  return [
    base("B13/existing/100+exclude-noon",         "B13",       "existing", 100, [noon]),
    base("B01/existing/100+exclude-noon",         "B01",       "existing", 100, [noon]),
    base("FIXED123/existing/100+exclude-noon",    "FIXED123",  "existing", 100, [noon]),
    base("B13v3Ex/model/30+exclude-noon",         "B13v3Ex",   "model",     30, [noon]),
    base("B13/existing/100+in-dominant",          "B13",       "existing", 100, [inDominant]),
    base("FIXED123/existing/100+in-dominant",     "FIXED123",  "existing", 100, [inDominant]),
    base("B13v3Ex/none/100+in-dominant",          "B13v3Ex",   "none",     100, [inDominant]),
    base("B13/existing/100+in-dom-afternoon",     "B13",       "existing", 100, [inDominant, afternoon]),
    base("FIXED123/existing/100+exclude-sigma-large", "FIXED123", "existing", 100, [excludeSigmaLarge]),
    base("B13v3Ex/model/30+in-dominant",          "B13v3Ex",   "model",     30, [inDominant]),
  ];
}
export function strategyCalibration(spec: StrategySpec, date: string, history: readonly StrategyForecast[]) {
  return history.filter((f) => f.modelId === spec.modelId && f.date < date &&
    Date.parse(f.at) < Date.parse(`${date}T00:00:00+09:00`) &&
    f.nativeAllowed && f.tickets.length > 0 && (spec.selection !== "existing" || f.existingAllowed))
    .map((f) => spec.selection === "existing" ? f.existingScore : f.modelScore).sort((a, b) => a - b);
}
export function decideStrategy(spec: StrategySpec, forecast: StrategyForecast,
  history: readonly StrategyForecast[], minCalibration = 30, calibration?: readonly number[]): StrategyDecision {
  if (forecast.modelId !== spec.modelId || !TARGET_RATES.includes(spec.targetRate as typeof TARGET_RATES[number]) ||
      !Number.isFinite(Date.parse(forecast.at)) || !Number.isFinite(Date.parse(forecast.cutoff)) ||
      !Number.isFinite(forecast.modelScore) || !Number.isFinite(forecast.existingScore) ||
      forecast.tickets.length > 2 || new Set(forecast.tickets).size !== forecast.tickets.length ||
      forecast.tickets.some((t) => !/^[1-6]-[1-6]-[1-6]$/.test(t) || new Set(t.split("-")).size !== 3) ||
      (forecast.probability !== null && (!Number.isFinite(forecast.probability) || forecast.probability < 0 || forecast.probability > 1.000000001)) ||
      Date.parse(forecast.at) >= Date.parse(forecast.cutoff))
    throw new Error("Invalid strategy/forecast");
  const score = spec.selection === "existing" ? forecast.existingScore : forecast.modelScore;
  const scores = calibration ?? strategyCalibration(spec, forecast.date, history);
  let threshold: number | null = null;
  let reason: StrategyDecision["reason"] = "selected";
  if (!forecast.tickets.length) reason = "no-tickets";
  else if (!forecast.nativeAllowed) reason = "native-skip";
  else if (spec.selection === "existing" && !forecast.existingAllowed) reason = "existing-gate";
  else if (!passesStrategyGates(forecast, spec.gates)) reason = "gate-blocked";
  else if (spec.selection !== "none" && spec.targetRate < 100) {
    if (scores.length < minCalibration) reason = "threshold-warmup";
    else {
      threshold = scores[Math.min(scores.length - 1, Math.floor(scores.length * (1 - spec.targetRate / 100)))];
      if (score < threshold) reason = "below-threshold";
    }
  }
  // Equal scores are retained: target rate is a historical quantile, never a quota using future races.
  return { strategyId: spec.id, raceId: forecast.raceId, at: forecast.at,
    buy: reason === "selected", reason, score, threshold, calibrationCount: scores.length };
}

// ---------------------------------------------------------------------------
// Unified Model Spec (Issue #192): selection + prediction + betting as 1 unit
// ---------------------------------------------------------------------------

export const UNIFIED_MODEL_SPEC_VERSION = "boat-model-v2" as const;
export type BoatTicketType = "trifecta" | "trio" | "exacta";

export type BetSizingPolicy =
  | { kind: "fixed"; stakePerTicket: number }
  | { kind: "total-budget"; totalStakePerRace: number; roundTo?: number }
  | { kind: "ev-proportional"; baseStake: number; maxStakePerTicket: number; roundTo?: number }
  | { kind: "kelly"; fraction: number; maxStakeFraction: number; roundTo?: number };

export interface ModelSelectionPolicy {
  mode: "none" | "existing" | "model" | "ev-only";
  targetRate?: number;
  gates?: readonly StrategyGate[];
}

export interface ModelPredictionPolicy {
  baseModelId: string;
  usePreCutoffOdds: boolean;
  probabilitySource: "distribution" | "top-tickets";
}

export interface ModelBettingPolicy {
  ticketTypes: readonly BoatTicketType[];
  selectionRule: "top-n" | "expected-value";
  evThreshold: number | null;
  minProbability?: number;
  maxTicketsPerRace: number;
  sizing: BetSizingPolicy;
}

/** Versioned model specification bundling selection, prediction, and betting under one ID/version. */
export interface UnifiedModelSpec {
  id: string;
  version: string;
  specVersion: typeof UNIFIED_MODEL_SPEC_VERSION;
  label?: string;
  selection: ModelSelectionPolicy;
  prediction: ModelPredictionPolicy;
  betting: ModelBettingPolicy;
  initialBankroll: number;
}

/** Pre-cutoff odds map by ticket type; values are payout multipliers (e.g. 12.5 means 1,250 yen per 100 yen). */
export type PreCutoffOddsByType = Partial<Record<BoatTicketType, Readonly<Record<string, number>>>>;

export interface SelectedBet {
  ticketType: BoatTicketType;
  combination: string;
  probability: number | null;
  odds: number | null;
  expectedValue: number | null;
  stakeYen: number;
}

export interface UnifiedModelDecision {
  modelId: string;
  modelVersion: string;
  raceId: string;
  at: string;
  buy: boolean;
  reason: StrategyDecision["reason"] | "no-positive-ev" | "missing-odds" | "zero-stake";
  bets: readonly SelectedBet[];
  totalStakeYen: number;
  score: number;
  threshold: number | null;
  calibrationCount: number;
}

const VALID_TICKET_TYPES: readonly BoatTicketType[] = ["trifecta", "trio", "exacta"];

export function validateUnifiedModelSpec(spec: UnifiedModelSpec): void {
  if (!spec.id || !spec.version || spec.specVersion !== UNIFIED_MODEL_SPEC_VERSION) {
    throw new Error("Invalid unified model identity/version");
  }
  if (!Number.isSafeInteger(spec.initialBankroll) || spec.initialBankroll < 0) {
    throw new Error("Invalid initialBankroll");
  }
  if (!spec.prediction.baseModelId) throw new Error("Missing baseModelId");
  const { selection, betting } = spec;
  if ((selection.mode === "existing" || selection.mode === "model") &&
      !TARGET_RATES.includes((selection.targetRate ?? 100) as typeof TARGET_RATES[number])) {
    throw new Error("Invalid selection targetRate");
  }
  if (!betting.ticketTypes.length || new Set(betting.ticketTypes).size !== betting.ticketTypes.length ||
      betting.ticketTypes.some((t) => !VALID_TICKET_TYPES.includes(t))) {
    throw new Error("Invalid ticketTypes");
  }
  if (!Number.isSafeInteger(betting.maxTicketsPerRace) || betting.maxTicketsPerRace < 1) {
    throw new Error("Invalid maxTicketsPerRace");
  }
  if (betting.selectionRule === "expected-value") {
    if (betting.evThreshold === null || !Number.isFinite(betting.evThreshold) || betting.evThreshold <= 0) {
      throw new Error("Expected-value selection requires a positive finite evThreshold");
    }
    if (!spec.prediction.usePreCutoffOdds) {
      throw new Error("Expected-value selection requires usePreCutoffOdds=true");
    }
  }
  if (betting.minProbability !== undefined &&
      (!Number.isFinite(betting.minProbability) || betting.minProbability < 0 || betting.minProbability > 1)) {
    throw new Error("Invalid minProbability");
  }
  const s = betting.sizing;
  if (s.kind === "fixed" && (!Number.isSafeInteger(s.stakePerTicket) || s.stakePerTicket <= 0)) {
    throw new Error("Invalid fixed stakePerTicket");
  }
  if (s.kind === "total-budget" && (!Number.isSafeInteger(s.totalStakePerRace) || s.totalStakePerRace <= 0)) {
    throw new Error("Invalid total-budget totalStakePerRace");
  }
  if (s.kind === "ev-proportional" &&
      (!Number.isSafeInteger(s.baseStake) || s.baseStake <= 0 ||
       !Number.isSafeInteger(s.maxStakePerTicket) || s.maxStakePerTicket < s.baseStake)) {
    throw new Error("Invalid ev-proportional sizing");
  }
  if (s.kind === "kelly" &&
      (!Number.isFinite(s.fraction) || s.fraction <= 0 || s.fraction > 1 ||
       !Number.isFinite(s.maxStakeFraction) || s.maxStakeFraction <= 0 || s.maxStakeFraction > 1)) {
    throw new Error("Invalid kelly sizing");
  }
  if ("roundTo" in s && s.roundTo !== undefined && (!Number.isSafeInteger(s.roundTo) || s.roundTo <= 0)) {
    throw new Error("Invalid roundTo");
  }
}

/** Convert a legacy StrategySpec into a UnifiedModelSpec without altering legacy behavior. */
export function toUnifiedModelSpec(spec: StrategySpec, version = "1.0.0"): UnifiedModelSpec {
  return {
    id: spec.id,
    version,
    specVersion: UNIFIED_MODEL_SPEC_VERSION,
    selection: { mode: spec.selection, targetRate: spec.targetRate, gates: spec.gates },
    prediction: { baseModelId: spec.modelId, usePreCutoffOdds: false, probabilitySource: "top-tickets" },
    betting: {
      ticketTypes: ["trifecta"],
      selectionRule: "top-n",
      evThreshold: null,
      maxTicketsPerRace: 2,
      sizing: { kind: "total-budget", totalStakePerRace: spec.cost, roundTo: 100 },
    },
    initialBankroll: spec.initial,
  };
}

/** Aggregate a trifecta probability distribution into trifecta, exacta, or trio ticket probabilities. */
export function ticketProbabilitiesFromDistribution(
  distribution: readonly { combination: string; probability: number }[],
  ticketType: BoatTicketType,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const item of distribution) {
    if (!Number.isFinite(item.probability) || item.probability < 0) continue;
    const parts = item.combination.split("-");
    if (parts.length !== 3) continue;
    let key: string;
    if (ticketType === "trifecta") key = item.combination;
    else if (ticketType === "exacta") key = `${parts[0]}-${parts[1]}`;
    else key = [...parts].sort((a, b) => Number(a) - Number(b)).join("-");
    out.set(key, (out.get(key) ?? 0) + item.probability);
  }
  return out;
}

function roundStake(raw: number, roundTo: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.floor((raw + 1e-9) / roundTo) * roundTo : 0;
}

function computeStakeYen(
  sizing: BetSizingPolicy,
  count: number,
  probability: number | null,
  odds: number | null,
  expectedValue: number | null,
  evThreshold: number | null,
  bankrollYen: number,
): number {
  const roundTo = "roundTo" in sizing && sizing.roundTo ? sizing.roundTo : 100;
  if (sizing.kind === "fixed") return sizing.stakePerTicket;
  if (sizing.kind === "total-budget") return roundStake(sizing.totalStakePerRace / Math.max(1, count), roundTo);
  if (sizing.kind === "ev-proportional") {
    const ratio = expectedValue && evThreshold && evThreshold > 0 ? Math.max(1, expectedValue / evThreshold) : 1;
    return Math.min(sizing.maxStakePerTicket, Math.max(sizing.baseStake, roundStake(sizing.baseStake * ratio, roundTo)));
  }
  // Fractional Kelly sizing
  if (probability === null || odds === null || odds <= 1) return 0;
  const fullKelly = (probability * odds - 1) / (odds - 1);
  if (fullKelly <= 0) return 0;
  const frac = Math.min(sizing.maxStakeFraction, fullKelly * sizing.fraction);
  return roundStake(bankrollYen * frac, roundTo);
}

export interface UnifiedDecisionOptions {
  history?: readonly StrategyForecast[];
  minCalibration?: number;
  calibration?: readonly number[];
  odds?: PreCutoffOddsByType;
  bankrollYen?: number;
}

/** Decide selection, ticket construction, and stake sizing for a UnifiedModelSpec before cutoff. */
export function decideUnifiedModel(
  spec: UnifiedModelSpec,
  forecast: StrategyForecast,
  options: UnifiedDecisionOptions = {},
): UnifiedModelDecision {
  validateUnifiedModelSpec(spec);
  if (forecast.modelId !== spec.prediction.baseModelId ||
      !Number.isFinite(Date.parse(forecast.at)) || !Number.isFinite(Date.parse(forecast.cutoff)) ||
      !Number.isFinite(forecast.modelScore) || !Number.isFinite(forecast.existingScore) ||
      Date.parse(forecast.at) >= Date.parse(forecast.cutoff)) {
    throw new Error("Invalid unified model/forecast");
  }

  const selMode = spec.selection.mode;
  const targetRate = spec.selection.targetRate ?? 100;
  const score = selMode === "existing" ? forecast.existingScore : forecast.modelScore;
  const legacyProxy: StrategySpec = {
    id: spec.id,
    version: STRATEGY_VERSION,
    modelId: spec.prediction.baseModelId,
    selection: selMode === "ev-only" ? "none" : selMode,
    targetRate,
    initial: spec.initialBankroll,
    cost: 200,
    gates: spec.selection.gates,
  };
  const scores = options.calibration ?? strategyCalibration(legacyProxy, forecast.date, options.history ?? []);
  let threshold: number | null = null;
  let blockReason: UnifiedModelDecision["reason"] | null = null;

  if (!forecast.nativeAllowed) blockReason = "native-skip";
  else if (selMode === "existing" && !forecast.existingAllowed) blockReason = "existing-gate";
  else if (!passesStrategyGates(forecast, spec.selection.gates)) blockReason = "gate-blocked";
  else if ((selMode === "existing" || selMode === "model") && targetRate < 100) {
    const minCal = options.minCalibration ?? 30;
    if (scores.length < minCal) blockReason = "threshold-warmup";
    else {
      threshold = scores[Math.min(scores.length - 1, Math.floor(scores.length * (1 - targetRate / 100)))];
      if (score < threshold) blockReason = "below-threshold";
    }
  }

  const empty = (reason: UnifiedModelDecision["reason"]): UnifiedModelDecision => ({
    modelId: spec.id, modelVersion: spec.version, raceId: forecast.raceId, at: forecast.at,
    buy: false, reason, bets: [], totalStakeYen: 0, score, threshold, calibrationCount: scores.length,
  });

  if (blockReason) return empty(blockReason);

  const bankrollYen = options.bankrollYen ?? spec.initialBankroll;
  const { betting, prediction } = spec;

  if (betting.selectionRule === "top-n") {
    if (prediction.probabilitySource === "top-tickets" &&
        betting.ticketTypes.length === 1 && betting.ticketTypes[0] === "trifecta") {
      const tickets = forecast.tickets.slice(0, betting.maxTicketsPerRace);
      if (!tickets.length) return empty("no-tickets");
      const bets: SelectedBet[] = tickets.map((combination) => {
        const probability = forecast.distribution?.find((d) => d.combination === combination)?.probability ?? null;
        const odds = options.odds?.trifecta?.[combination] ?? null;
        const expectedValue = probability !== null && odds !== null ? probability * odds : null;
        const stakeYen = computeStakeYen(betting.sizing, tickets.length, probability, odds, expectedValue, betting.evThreshold, bankrollYen);
        return { ticketType: "trifecta" as const, combination, probability, odds, expectedValue, stakeYen };
      }).filter((b) => b.stakeYen > 0);
      if (!bets.length) return empty("zero-stake");
      return {
        modelId: spec.id, modelVersion: spec.version, raceId: forecast.raceId, at: forecast.at,
        buy: true, reason: "selected", bets, totalStakeYen: bets.reduce((s, b) => s + b.stakeYen, 0),
        score, threshold, calibrationCount: scores.length,
      };
    }

    if (!forecast.distribution?.length) return empty("no-tickets");
    const candidates: { ticketType: BoatTicketType; combination: string; probability: number; odds: number | null; expectedValue: number | null }[] = [];
    for (const ticketType of betting.ticketTypes) {
      const probs = ticketProbabilitiesFromDistribution(forecast.distribution, ticketType);
      for (const [combination, probability] of probs.entries()) {
        if (betting.minProbability !== undefined && probability < betting.minProbability) continue;
        const odds = options.odds?.[ticketType]?.[combination] ?? null;
        candidates.push({ ticketType, combination, probability, odds, expectedValue: odds !== null ? probability * odds : null });
      }
    }
    candidates.sort((a, b) => b.probability - a.probability || a.combination.localeCompare(b.combination));
    const chosen = candidates.slice(0, betting.maxTicketsPerRace);
    if (!chosen.length) return empty("no-tickets");
    const bets: SelectedBet[] = chosen.map((c) => ({
      ...c,
      stakeYen: computeStakeYen(betting.sizing, chosen.length, c.probability, c.odds, c.expectedValue, betting.evThreshold, bankrollYen),
    })).filter((b) => b.stakeYen > 0);
    if (!bets.length) return empty("zero-stake");
    return {
      modelId: spec.id, modelVersion: spec.version, raceId: forecast.raceId, at: forecast.at,
      buy: true, reason: "selected", bets, totalStakeYen: bets.reduce((s, b) => s + b.stakeYen, 0),
      score, threshold, calibrationCount: scores.length,
    };
  }

  // Expected-value selection: buy only tickets where estimatedProbability * odds > evThreshold
  if (!forecast.distribution?.length) return empty("no-tickets");
  if (!options.odds) return empty("missing-odds");
  const evThreshold = betting.evThreshold!;
  const evCandidates: { ticketType: BoatTicketType; combination: string; probability: number; odds: number; expectedValue: number }[] = [];
  let sawAnyOdds = false;
  for (const ticketType of betting.ticketTypes) {
    const oddsMap = options.odds[ticketType];
    if (!oddsMap) continue;
    const probs = ticketProbabilitiesFromDistribution(forecast.distribution, ticketType);
    for (const [combination, probability] of probs.entries()) {
      if (betting.minProbability !== undefined && probability < betting.minProbability) continue;
      const odds = oddsMap[combination];
      if (typeof odds !== "number" || !Number.isFinite(odds) || odds <= 0) continue;
      sawAnyOdds = true;
      const expectedValue = probability * odds;
      if (expectedValue > evThreshold) {
        evCandidates.push({ ticketType, combination, probability, odds, expectedValue });
      }
    }
  }
  if (!sawAnyOdds) return empty("missing-odds");
  if (!evCandidates.length) return empty("no-positive-ev");
  evCandidates.sort((a, b) => b.expectedValue - a.expectedValue || b.probability - a.probability || a.combination.localeCompare(b.combination));
  const chosen = evCandidates.slice(0, betting.maxTicketsPerRace);
  const bets: SelectedBet[] = chosen.map((c) => ({
    ...c,
    stakeYen: computeStakeYen(betting.sizing, chosen.length, c.probability, c.odds, c.expectedValue, evThreshold, bankrollYen),
  })).filter((b) => b.stakeYen > 0);
  if (!bets.length) return empty("zero-stake");
  return {
    modelId: spec.id, modelVersion: spec.version, raceId: forecast.raceId, at: forecast.at,
    buy: true, reason: "selected", bets, totalStakeYen: bets.reduce((s, b) => s + b.stakeYen, 0),
    score, threshold, calibrationCount: scores.length,
  };
}

/** Reference unified model presets demonstrating selection + prediction + EV betting in one spec. */
export function exampleEvUnifiedModels(): UnifiedModelSpec[] {
  return [
    {
      id: "B13v3Ex-ev-trifecta-v1",
      version: "1.0.0",
      specVersion: UNIFIED_MODEL_SPEC_VERSION,
      label: "B13v3Ex 期待値選定 (3連単 EV>1.15)",
      selection: {
        mode: "ev-only",
        gates: [{ kind: "exclude-cutoff-hour-jst", hours: [11, 12, 13, 14] }],
      },
      prediction: {
        baseModelId: "B13v3Ex",
        usePreCutoffOdds: true,
        probabilitySource: "distribution",
      },
      betting: {
        ticketTypes: ["trifecta"],
        selectionRule: "expected-value",
        evThreshold: 1.15,
        minProbability: 0.02,
        maxTicketsPerRace: 4,
        sizing: { kind: "ev-proportional", baseStake: 100, maxStakePerTicket: 500, roundTo: 100 },
      },
      initialBankroll: 100_000,
    },
    {
      id: "HydroEns-ev-mixed-v1",
      version: "1.0.0",
      specVersion: UNIFIED_MODEL_SPEC_VERSION,
      label: "HydroEns 期待値選定 (2連単・3連複混合 EV>1.10)",
      selection: {
        mode: "model",
        targetRate: 50,
        gates: [{ kind: "require-condition", condition: "scenario:in_dominant" }],
      },
      prediction: {
        baseModelId: "HydroEns",
        usePreCutoffOdds: true,
        probabilitySource: "distribution",
      },
      betting: {
        ticketTypes: ["exacta", "trio"],
        selectionRule: "expected-value",
        evThreshold: 1.1,
        minProbability: 0.05,
        maxTicketsPerRace: 3,
        sizing: { kind: "fixed", stakePerTicket: 200 },
      },
      initialBankroll: 100_000,
    },
  ];
}
