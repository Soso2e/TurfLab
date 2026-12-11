import { describe, expect, it } from "vitest";
import { expandStudioPlan, parseStudioPlan, STUDIO_VERSION } from "../packages/shared/src/boatrace-research-studio";
const plan = { version: STUDIO_VERSION, modelIds: ["B13", "B01", "B13"],
  selections: ["none", "existing", "model"], targetRates: [30, 100, 30],
  from: "2026-11-01", to: "2026-11-30" };
describe("Research Studio plan", () => {
  it("normalizes and expands only existing evaluator cases", () => {
    const p = parseStudioPlan(plan);
    expect(p.modelIds).toEqual(["B01", "B13"]);
    expect(expandStudioPlan(p)).toHaveLength(10);
    expect(new Set(expandStudioPlan(p).map((s) => s.id)).size).toBe(10);
  });
  it("rejects unsupported ticket types and invalid dates", () => {
    expect(() => parseStudioPlan({ ...plan, ticketType: "exacta" })).toThrow();
    expect(() => parseStudioPlan({ ...plan, from: "2026-02-30" })).toThrow();
    expect(() => parseStudioPlan({ ...plan, targetRates: [99] })).toThrow();
  });
  it("rejects case explosion", () => {
    expect(() => parseStudioPlan({ ...plan, modelIds: Array.from({length: 64}, (_, i) => "m" + i),
      targetRates: [100, 75, 50, 30, 20, 10] })).toThrow();
  });
  it("keeps unselected baseline independent of rate", () => {
    const p = parseStudioPlan({ ...plan, selections: ["none"], targetRates: [10] });
    expect(expandStudioPlan(p).map((s) => s.targetRate)).toEqual([100, 100]);
  });
});
