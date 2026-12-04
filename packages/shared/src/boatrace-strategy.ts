/** Research only. Prediction, ticket construction, selection and funding have separate identities. */
export const STRATEGY_VERSION = "boat-strategy-v1";
export const TARGET_RATES = [100, 75, 50, 30, 20, 10] as const;
export interface StrategySpec {
  id: string;
  version: typeof STRATEGY_VERSION;
  modelId: string;
  selection: "none" | "existing" | "model";
  targetRate: number;
  initial: number;
  cost: 200;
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
  reason: "selected" | "native-skip" | "no-tickets" | "existing-gate" | "threshold-warmup" | "below-threshold";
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
