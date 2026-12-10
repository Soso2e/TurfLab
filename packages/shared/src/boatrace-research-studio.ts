/** Research Studio v1: shared, bounded experiment definition. No runtime writes. */
import { TARGET_RATES, strategySpecs, type StrategySpec } from "./boatrace-strategy";

export const STUDIO_VERSION = "research-studio-v1";
export const MAX_STUDIO_CASES = 256;
export const STUDIO_SELECTIONS = ["none", "existing", "model"] as const;
export interface StudioPlan {
  version: typeof STUDIO_VERSION;
  modelIds: string[];
  selections: StrategySpec["selection"][];
  targetRates: number[];
  from: string;
  to: string;
}
function date(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
function unique<T>(values: T[]): T[] { return [...new Set(values)].sort(); }
export function parseStudioPlan(input: unknown): StudioPlan {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid plan");
  const p = input as Record<string, unknown>;
  const keys = ["version", "modelIds", "selections", "targetRates", "from", "to"];
  if (Object.keys(p).some((k) => !keys.includes(k))) throw new Error("Unsupported experiment field");
  if (p.version !== STUDIO_VERSION || !date(p.from) || !date(p.to) || p.from > p.to)
    throw new Error("Invalid version or evaluation dates");
  if (!Array.isArray(p.modelIds) || !p.modelIds.length || p.modelIds.length > 64 ||
      p.modelIds.some((id: unknown) => typeof id !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(id)))
    throw new Error("Invalid model IDs");
  if (!Array.isArray(p.selections) || !p.selections.length ||
      p.selections.some((s: unknown) => !STUDIO_SELECTIONS.includes(s as StrategySpec["selection"])))
    throw new Error("Invalid selection modes");
  if (!Array.isArray(p.targetRates) || !p.targetRates.length ||
      p.targetRates.some((r: unknown) => !TARGET_RATES.includes(r as typeof TARGET_RATES[number])))
    throw new Error("Invalid target rates");
  const plan: StudioPlan = { version: STUDIO_VERSION, modelIds: unique(p.modelIds as string[]),
    selections: unique(p.selections as StrategySpec["selection"][]),
    targetRates: unique(p.targetRates as number[]).sort((a, b) => b - a), from: p.from, to: p.to };
  expandStudioPlan(plan);
  return plan;
}
/** The existing evaluator supports only native trifecta tickets and 200 yen/race.
 * No synthetic payout conversion or unsupported ticket counts are allowed. */
export function expandStudioPlan(plan: StudioPlan): StrategySpec[] {
  const cases = strategySpecs(plan.modelIds).filter((s) =>
    plan.selections.includes(s.selection) && (s.selection === "none" || plan.targetRates.includes(s.targetRate)));
  if (!cases.length || cases.length > MAX_STUDIO_CASES) throw new Error("Experiment case limit exceeded or empty");
  return cases;
}
