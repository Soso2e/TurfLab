/** Local research only; operates on existing frozen forecast cache and archive inputs. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import { parseArgs } from "node:util";
import { loadStrategyDataset } from "./boatrace-strategy-research";
import { evaluateStrategies } from "../packages/shared/src/boatrace-strategy-research";
import { parseStudioPlan, expandStudioPlan, STUDIO_VERSION } from "../packages/shared/src/boatrace-research-studio";
import type { StrategyForecast } from "../packages/shared/src/boatrace-strategy";

const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const serialize = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
function inside(parent: string, child: string) {
  const rel = relative(parent, child);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}
export function studioCli() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    plan: { type: "string" }, data: { type: "string" }, cache: { type: "string" },
    out: { type: "string" }, historical: { type: "boolean", default: false },
  } });
  const command = positionals[0];
  if (positionals.length !== 1 || !values.plan || !["plan", "run"].includes(command))
    throw new Error("Usage: research-studio plan|run --plan <json> [--data <data checkout> --cache <backtest dir> --out <private output parent> --historical]");
  const plan = parseStudioPlan(JSON.parse(readFileSync(values.plan, "utf8")));
  const specs = expandStudioPlan(plan);
  if (command === "plan") {
    console.log(serialize({ plan, cases: specs, caseCount: specs.length, mode: "retrospective-only" }));
    return;
  }
  if (!values.data || !values.cache || !values.out) throw new Error("run requires --data, --cache and --out");
  const dataRoot = realpathSync(values.data), cache = realpathSync(values.cache), out = resolve(values.out);
  // Require an existing private output parent; resolve symlinks before creating a run.
  const parent = realpathSync(dirname(out));
  const target = join(parent, out.split(sep).pop() ?? "");
  const roots = [dataRoot, cache, realpathSync(process.cwd())];
  if (roots.some((root) => inside(root, target))) throw new Error("Output must be outside both checkouts and forecast cache");
  const raw = readFileSync(join(cache, "forecasts.jsonl"));
  const forecastHash = digest(raw);
  const previous = JSON.parse(readFileSync(join(cache, "report.json"), "utf8")) as { metadata?: { forecastFileHash?: string; historicalTimingAssumed?: boolean } };
  if (previous.metadata?.forecastFileHash !== forecastHash) throw new Error("Missing or mismatched forecast cache hash");
  const forecasts = raw.toString("utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as StrategyForecast);
  const models = new Set(forecasts.map((f) => f.modelId));
  if (plan.modelIds.some((id) => !models.has(id))) throw new Error("Model absent in cached forecasts");
  if (new Set(forecasts.map((f) => JSON.stringify([f.raceId, f.modelId]))).size !== forecasts.length ||
      forecasts.some((f) => !Number.isFinite(Date.parse(f.at)) || !Number.isFinite(Date.parse(f.cutoff)) || Date.parse(f.at) >= Date.parse(f.cutoff)))
    throw new Error("Duplicate or late forecast");
  if (plan.modelIds.some((id) => !forecasts.some((f) => f.modelId === id && f.date >= plan.from && f.date <= plan.to)))
    throw new Error("Requested model has no forecasts in evaluation period");
  const codeSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim()) throw new Error("Run from a clean code checkout");
  const dataset = loadStrategyDataset(dataRoot, values.historical);
  const source = { codeSha, dataSha: dataset.dataSha, manifest: dataset.manifest, forecastHash,
    forecastSource: previous.metadata, historicalTimingAssumed: Boolean(values.historical || previous.metadata.historicalTimingAssumed) };
  const id = digest(serialize({ plan, source, version: STUDIO_VERSION }));
  const evaluation = evaluateStrategies(forecasts, dataset.results, specs, { from: plan.from, to: plan.to });
  const reports = evaluation.reports.map((r) => {
    const { ledger, ...bankroll } = r.bankroll;
    return { ...r, bankroll, ledgerEntries: ledger.length };
  });
  // Exclusive new output directory; never overwrite past research or write production state.
  mkdirSync(target);
  writeFileSync(join(target, "report.json"), serialize({ version: STUDIO_VERSION, id, plan, source,
    mode: "retrospective-only", warning: "Exploratory replay, not independent evidence or an adoption decision.",
    reports, agreement: evaluation.agreement }), { flag: "wx" });
  console.log(serialize({ id, cases: reports.length, output: join(target, "report.json") }));
}
if (process.argv[1]?.endsWith("boatrace-research-studio.ts")) {
  try { studioCli(); } catch (err) { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; }
}
