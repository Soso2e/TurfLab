import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  auditPredictionCoverage,
  normalizeRaceInput,
  parsePredictionDeskOutput,
  toManualRecordPayload,
  type HorseUpsideAssessment,
  type PredictionDeskBet,
  type PredictionPick,
} from "../packages/shared/src/prediction-desk";

const pick = (n: number): PredictionPick => ({
  horse_number: n, horse_name: `horse-${n}`, reason: "事前の能力・適性",
});
const bet = (selections: number[]): PredictionDeskBet => ({
  ticket_type: "trio", selections, suggested_amount_yen: 100,
  bucket: "solid", reason: "能力と適性",
});
const assessment = (n: number): HorseUpsideAssessment => ({
  horse_number: n,
  ability_ceiling: "high", consistency: "low", distance_fit: "medium",
  condition_fit: "unknown", ceiling_evidence: "同クラス長距離で僅差",
  consistency_evidence: "好走と大敗が混在", scenario: "持続力戦で浮上",
  risk: "道悪は未経験",
});
const race = normalizeRaceInput({
  date_jst: "2026-12-26", track: "テスト場", race_no: 11,
  scheduled_start_at_jst: "2026-12-26T15:40:00+09:00",
  horses: [1, 2, 13, 15].map((n) => ({
    horse_number: n, horse_name: `horse-${n}`,
  })),
});
const base = {
  bet_pattern: "custom", axis: [pick(2)], partners: [pick(1), pick(13)],
  longshots: [pick(15)], bets: [bet([1, 2, 13]), bet([2, 13, 15])],
  horse_assessments: [1, 2, 13, 15].map(assessment),
  coverage_exclusions: [],
  rationale: "根拠", trend_summary: "未確認",
  pace_scenario: { pace: "middle", summary: "持続力戦", favored: [], unfavored: [] },
};

describe("prediction desk independent upside and coverage audit", () => {
  it("flags a selected outsider missing from the primary pair, without adding tickets", () => {
    const out = parsePredictionDeskOutput(base, race);
    assert.ok(out.pattern_warnings.some((w) => w.includes("組合せ漏れ確認: 1-2-15")));
    assert.deepEqual(out.bets, base.bets);
    assert.equal(out.horse_assessments?.find((a) => a.horse_number === 15)?.consistency, "low");
    const meta = toManualRecordPayload(race, out).prediction_desk_meta as Record<string, unknown>;
    assert.deepEqual(meta.horse_assessments, out.horse_assessments);
    assert.equal(out.auto_weight_update, false);
    assert.equal(out.real_money, false);
  });
  it("accepts the same ticket count with a covered primary pair", () => {
    const out = parsePredictionDeskOutput({ ...base, bets: [bet([1, 2, 13]), bet([15, 2, 1])] }, race);
    assert.ok(!out.pattern_warnings.some((w) => w.includes("組合せ漏れ確認")));
    assert.equal(out.bets.length, 2);
  });
  it("keeps a reasoned omission visible and can reparse normalized output", () => {
    const out = parsePredictionDeskOutput({ ...base, coverage_exclusions: [
      { selections: [15, 1, 2], reason: "外枠と未経験馬場の不確実性" },
    ] }, race);
    assert.ok(out.pattern_warnings.some((w) => w.includes("1-2-15: 比較のうえ不採用")));
    assert.deepEqual(parsePredictionDeskOutput(out, race), out);
  });
  it("flags a high-ceiling horse not selected and honors an explicit pass", () => {
    const input = { axis: [pick(2)], partners: [pick(1), pick(13)], longshots: [],
      bets: [bet([1, 2, 13])], assessments: [assessment(15)], exclusions: [] };
    assert.ok(auditPredictionCoverage(input).some((w) => w.includes("15番")));
    assert.deepEqual(auditPredictionCoverage({ ...input, bets: [] }), []);
  });
  it("does not treat unknown distance as positive or a trifecta as trio coverage", () => {
    const input = { axis: [pick(2)], partners: [pick(1)], longshots: [pick(15)],
      bets: [bet([1, 2, 13]), { ...bet([1, 15, 2]), ticket_type: "trifecta" as const }],
      assessments: [{ ...assessment(13), distance_fit: "unknown" as const }], exclusions: [] };
    const warnings = auditPredictionCoverage(input);
    assert.ok(warnings.some((w) => w.includes("1-2-15")));
    assert.ok(!warnings.some((w) => w.startsWith("13番")));
  });
  it("validates assessment and exclusion horse numbers, and preserves legacy outputs", () => {
    assert.throws(() => parsePredictionDeskOutput({ ...base, horse_assessments: [assessment(15), assessment(15)] }, race));
    assert.throws(() => parsePredictionDeskOutput({ ...base, horse_assessments: [assessment(9)] }, race));
    assert.throws(() => parsePredictionDeskOutput({ ...base, coverage_exclusions: [{ selections: [1, 2, 9], reason: "test" }] }, race));
    const old = parsePredictionDeskOutput({ ...base, horse_assessments: undefined }, race);
    assert.ok(old.pattern_warnings.some((w) => w.includes("診断未完了")));
    assert.deepEqual(old.bets, base.bets);
  });
});
