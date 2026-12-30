import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { obj, rows, type Row } from "../packages/shared/src/domain";
import type { Forecast, RaceResult } from "../packages/shared/src/forecast-contract";
import { buildReport } from "../scripts/forecast-eval";
import { AI_FORECASTER_ID, forecastRace, INDEPENDENT_ASSESSMENT_PROMPT } from "../scripts/independent-ai-assessment";
import { LocalPredictionWorker, immutableLocalFile } from "../scripts/local-prediction-worker";
import { mathForecastRequest, runLearningDbBuild, runMathForecast } from "../scripts/math-forecast";

const run = promisify(execFile);
const python = process.env.TURFLAB_PYTHON_BIN ?? "python";
afterEach(() => { vi.useRealTimers(); });

const day = "2026-12-31", start = "2026-12-31T06:00:00.000Z";
const pack = (over: Row = {}): Row => ({
  pack_hash: "d".repeat(64), information_cutoff_at: "2026-12-31T00:30:00.000Z", snapshot_id: "s", evidence: [],
  race: { race_id: "r1", race_date_jst: day, race_number: 5, jurisdiction: "NAR", scheduled_start_at: start, ...over },
  track: { name: "高知" }, course: { surface: "ダート", distance_m: 1400 },
  entries: [1, 2, 3, 4, 5].map((n) => ({ horse_number: n, horse_name: `馬00${n}`, jockey_name: "騎手01", draw_number: n, carried_weight_kg: 55, status: n === 5 ? "scratched" : "active", popularity: n, odds: 2 })),
  research: { history_version: "official-history-v1", going: "良", horses: [{ horse_number: 1, recent_runs: [{ date_jst: "2026-12-10", track: "高知", distance_m: 1400, finish: 2, field_size: 9, corners: [1, 1], popularity: 1 }] }] },
});
const forecast = (id: string, kind: "math" | "ai", no: number, p: number[]): Forecast => ({
  schema_version: "forecast-v1", report_type: "race_forecast",
  forecaster: { id, kind, model_version: "t", model_knowledge_cutoff: null },
  race: { ...forecastRace(pack()), race_no: no, race_key_human: `${day}|高知|${no}R` },
  cutoff_at: "2026-12-31T00:30:00.000Z", generated_at: "2026-12-31T01:00:00.000Z", input_hash: "d".repeat(64),
  inputs_attestation: { odds_used: false, popularity_used: false, external_forecasts_used: false },
  horses: p.map((win_probability, i) => ({ horse_number: i + 1, win_probability, top3_probability: null, corner_ranks: null, missing: null })),
  pace: null, reason_categories: [],
});

async function archive() {
  const home = await mkdtemp(path.join(tmpdir(), "turflab-math-"));
  await run(python, ["-c", "import sys;sys.path.insert(0,'scripts/python');from pathlib import Path;from forecast_lab import synthetic as s;s.write_nar_csv(s.generate(days=30),Path(sys.argv[1]))", path.join(home, "nar-csv")]);
  return home;
}

it("hands the math model only pre-race facts of the fixed pack", () => {
  const request = mathForecastRequest(pack(), "2026-12-31T01:00:00.000Z");
  expect(rows(obj(request.race).entries).map((e) => e.horse_number)).toEqual([1, 2, 3, 4]);
  expect(JSON.stringify(request)).not.toMatch(/odds|popularity/u);
});

it("the AI prompt does not mention the math prediction as a starting point", () => {
  expect(INDEPENDENT_ASSESSMENT_PROMPT).not.toMatch(/math_prediction|数理/u);
});

it("runs the real Python model and builds the learning DB beside the saved files", async () => {
  const home = await archive();
  const options = { csvDir: path.join(home, "nar-csv"), modelPath: path.join(home, "learning", "math-m1-frozen.json"), now: new Date("2026-12-31T01:00:00Z") };
  const made = await runMathForecast(pack(), options);
  expect(made.race.race_key_human).toBe(`${day}|高知|5R`);
  expect(made.horses.map((h) => h.horse_number)).toEqual([1, 2, 3, 4]);
  expect(made.horses.reduce((s, h) => s + h.win_probability, 0)).toBeCloseTo(1, 4);
  expect(obj(made.training as Row).history).toMatchObject({ pack_runs_added: 1 });
  const built = await runLearningDbBuild(home);
  expect(built).toMatchObject({ races: 360, races_quarantined: 0, features: "ok", final_odds: 0 });
  expect((await readdir(path.join(home, "learning"))).sort()).toEqual(expect.arrayContaining(["build-report.json", "learning-odds.sqlite", "learning.sqlite"]));
  await expect(runMathForecast(pack(), { ...options, csvDir: path.join(home, "none") })).rejects.toThrow();
}, 60_000);

it("the Worker freezes one math forecast per NAR race, reports failures, and compares after the result", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = "2026-12-31T01:00:00.000Z";
  vi.setSystemTime(now);
  const home = await mkdtemp(path.join(tmpdir(), "turflab-mathw-")), exchange = path.join(home, "exchange");
  await mkdir(path.join(home, "nar-csv"));
  await writeFile(path.join(home, "nar-csv", "x.csv"), "a\n");
  const packs = [pack(), { ...pack({ race_id: "r2", race_number: 6 }), pack_hash: "e".repeat(64) }, { ...pack({ race_id: "r3", race_number: 7, jurisdiction: "JRA" }), pack_hash: "f".repeat(64) }];
  for (const p of packs)
    await immutableLocalFile(exchange, `packs/${day}/${obj(p.race).race_id}-${p.pack_hash}.json`, JSON.stringify({ pack: p, prediction_path: `predictions/${day}/${obj(p.race).race_id}.json`, prediction_template: {} }));
  let results: Row[] = [];
  const api = async (url: string): Promise<Row> => (url === "/daily-state" ? { races: results } : { predictions: [] });
  const infer = async (_d: string, prompt: string): Promise<Row> => (prompt.includes("最大") ? { races: [], limitations: [] } : { blocked: true, reason: "x" });
  const worker = new LocalPredictionWorker(home, api, "", "fixture", infer);
  await worker.init();
  const made = vi.fn(async (p: Row) => {
    if (obj(p.race).race_id === "r2") throw new Error("No module named 'numpy'");
    return forecast("math-m1", "math", 5, [0.4, 0.3, 0.2, 0.1]);
  });
  const buildDb = vi.fn(async (): Promise<Row> => ({ races: 1 }));
  worker.mathTools = { forecast: made, buildDb };
  // Collection steps take one cycle each; the forecast is frozen on the cycle that predicts.
  const notes: Row[] = [], issues: Row[] = [];
  for (let i = 0; i < 6; i++) {
    const report = await worker.tick(new Date(now));
    notes.push(...rows(report.math_forecasts));
    issues.push(...rows(report.job_issues));
  }
  expect(notes).toEqual(expect.arrayContaining([
    { race_id: "r1", status: "locked" }, { race_id: "r2", status: "failed", reason: "No module named 'numpy'" },
    expect.objectContaining({ race_id: "r3", status: "out_of_scope" })]));
  expect(issues).toContainEqual(expect.objectContaining({ job: "math-forecast:r2" }));
  const file = path.join(exchange, "forecasts", day, "2026-12-31_高知_5R", "math-m1.json");
  const frozen = await readFile(file, "utf8");
  // r1 was computed once over all cycles, and the DB is built once a day.
  expect(made.mock.calls.filter(([p]) => obj(p.race).race_id === "r1")).toHaveLength(1);
  expect(await readFile(file, "utf8")).toBe(frozen);
  expect(buildDb).toHaveBeenCalledTimes(1);
  // The AI's record of the same race, then the official result.
  await writeFile(path.join(path.dirname(file), `${AI_FORECASTER_ID}.json`), JSON.stringify(forecast(AI_FORECASTER_ID, "ai", 5, [0.25, 0.25, 0.25, 0.25])));
  vi.setSystemTime("2026-12-31T06:30:00.000Z");
  results = [{ race: packs[0].race!, official_result: { official_status: "official", race_id: "r1", result_id: "x", revision: 1, finish_order_json: [[1], [2], [3], [4]], entry_status_json: {} } }];
  const after = await worker.tick(new Date("2026-12-31T06:30:00.000Z"));
  expect(obj(after.learning).forecast_comparison).toMatchObject({
    locked_math: 1, locked_ai: 1, races_compared: 1, log_loss: { math: 0.91629, ai: 1.38629, uniform: 1.38629 },
    ai_minus_math: { races: 1, verdict: "insufficient_sample" },
  });
});

it("counts a forecast for another field instead of failing the whole comparison", () => {
  const result = (no: number, winner: number): RaceResult => ({ race_key_human: `${day}|高知|${no}R`, date_jst: day, winners: [winner], finishers: [{ horse_number: winner, finish: 1 }] });
  const report = buildReport([1, 2].flatMap((no) => [forecast("math-m1", "math", no, [0.5, 0.5]), forecast(AI_FORECASTER_ID, "ai", no, [0.6, 0.4])]),
    [result(1, 1), result(2, 9)], 0, "math-m1", AI_FORECASTER_ID);
  expect(report.counts).toMatchObject({ paired: 1, field_mismatch: 2 });
  expect(report.head_to_head.ai_minus_math).toMatchObject({ races: 1, verdict: "insufficient_sample" });
});
