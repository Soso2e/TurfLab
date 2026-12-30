import { spawn } from "node:child_process";
import path from "node:path";
import { obj, rows, type Row } from "../packages/shared/src/domain";
import { validateForecast, type Forecast } from "../packages/shared/src/forecast-contract";
import { forecastRace } from "./independent-ai-assessment";

/** The forecast lab needs numpy; TURFLAB_FORECAST_PYTHON_BIN lets it live in its own environment. */
const pythonBin = () => process.env.TURFLAB_FORECAST_PYTHON_BIN ?? process.env.TURFLAB_PYTHON_BIN ?? "python";
const script = (...parts: string[]) => path.join(process.cwd(), "scripts", "python", ...parts);

/** Runs one Python command and returns the JSON it prints. Rejects with the last line of stderr. */
function runPythonJson(args: string[], input: string, timeoutMs: number): Promise<Row> {
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "";
    const child = spawn(pythonBin(), args, {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Pythonが${Math.round(timeoutMs / 1000)}秒で終わらない`)); }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.stdin.on("error", () => {}); // a child that exits early reports through "close"
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(stderr.trim().split(/\r?\n/u).at(-1)?.slice(0, 300) || `Python終了コード ${code}`));
      try { resolve(obj(JSON.parse(stdout))); } catch { reject(new Error("Pythonの出力がJSONではない")); }
    });
    child.stdin.end(input, "utf8");
  });
}

/** Only pre-race facts of the fixed pack. No odds, no popularity, no AI or outside opinion. */
export function mathForecastRequest(pack: Row, generatedAt: string): Row {
  const race = obj(pack.race), course = obj(pack.course ?? {});
  return {
    cutoff_at: pack.information_cutoff_at ?? generatedAt, generated_at: generatedAt,
    race: {
      track: obj(pack.track).name ?? null, race_date_jst: race.race_date_jst ?? null, race_no: race.race_number ?? null,
      surface: course.surface ?? null, distance_m: course.distance_m ?? null, scheduled_start_at: race.scheduled_start_at ?? null,
      entries: rows(pack.entries).filter((e) => e.status === "active").map((e) => ({
        horse_number: e.horse_number!, horse_name: e.horse_name ?? null, jockey_name: e.jockey_name ?? null,
        draw_number: e.draw_number ?? null, weight_kg: e.carried_weight_kg ?? null,
      })),
    },
    horses: rows(obj(pack.research ?? {}).horses ?? []).map((h) => ({
      horse_number: h.horse_number!,
      recent_runs: rows(h.recent_runs ?? []).map((r) => ({
        date_jst: r.date_jst ?? null, track: r.track ?? null, surface: r.surface ?? null, distance_m: r.distance_m ?? null,
        finish: r.finish ?? null, field_size: r.field_size ?? null, corners: r.corners ?? [],
      })),
    })),
  };
}

export type MathForecastOptions = { csvDir: string; modelPath: string; timeoutMs?: number; now?: Date };

/** One forecast-v1 record from the frozen M1 weights. Throws when Python, numpy or the archive is not usable. */
export async function runMathForecast(pack: Row, options: MathForecastOptions): Promise<Forecast> {
  const raw = await runPythonJson(
    [script("forecast_lab", "cli.py"), "live", "--csv-dir", options.csvDir, "--model", options.modelPath],
    JSON.stringify(mathForecastRequest(pack, (options.now ?? new Date()).toISOString())), options.timeoutMs ?? 180_000,
  );
  // Same race identity as the AI's record, so the two can be paired.
  const record = { ...raw, race: { ...obj(raw.race), ...forecastRace(pack) } };
  const checked = validateForecast(record, rows(pack.entries).filter((e) => e.status === "active").map((e) => Number(e.horse_number)));
  if (!checked.ok) throw new Error(checked.errors.slice(0, 3).join(" / "));
  return checked.forecast;
}

/** Rebuilds the analysis DB in <home>/learning. The production database is neither read nor written. */
export async function runLearningDbBuild(home: string, timeoutMs = 600_000): Promise<Row> {
  const cli = script("learning_db", "cli.py"), out = path.join(home, "learning");
  // Payout tables exist only in the monthly archive; files present in both places are read once.
  const db = await runPythonJson([cli, "build", "--csv-dir", path.join(home, "nar-csv"),
    "--csv-dir", path.join(home, "nar-archive"), "--exchange-dir", path.join(home, "exchange"),
    "--experiments-dir", path.join(out, "experiments"), "--out", path.join(out, "learning.sqlite"),
    "--report", path.join(out, "build-report.json")], "", timeoutMs);
  const odds = await runPythonJson([cli, "odds", "--odds-dir", path.join(home, "nar-archive"),
    "--out", path.join(out, "learning-odds.sqlite"), "--report", path.join(out, "odds-report.json")], "", timeoutMs);
  const count = obj(db.rows);
  return { races: count.races ?? 0, runners: count.runners ?? 0, payouts: count.payouts ?? 0, forecasts: count.forecasts ?? 0, lessons: count.lessons ?? 0,
    races_quarantined: obj(db.archive).races_quarantined ?? 0, features: obj(db.features).status ?? null,
    final_odds: odds.rows ?? 0, content_sha256: db.content_sha256 ?? null };
}
