/**
 * 候補戦略(candidateSpecs)を固定済みforecasts.jsonlに対して評価する読取専用スクリプト。
 * baseline 156戦略の既存出力・予測・判断は書換えない。候補の決定は候補ID×固定forecastsから新規に計算し、
 * 会計規則(outcome)は本番と同一。rescoreがframeworkとして "frozen" 必須のため、別スクリプトで提供する。
 */
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BoatResult } from "../packages/shared/src/boatrace";
import { loadArchiveInputs } from "./boatrace-research-cli";
import { candidateSpecs, decideStrategy, strategyCalibration, type StrategyDecision, type StrategyForecast } from "../packages/shared/src/boatrace-strategy";
import { evaluateStrategies } from "../packages/shared/src/boatrace-strategy-research";

async function readJsonl<T>(path: string): Promise<T[]> {
  const rows: T[] = [];
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity }))
    if (line) rows.push(JSON.parse(line) as T);
  return rows;
}
function pct(v: number | null) { return v === null ? "—" : (v * 100).toFixed(1) + "%"; }

async function main() {
  const { values } = parseArgs({ options: {
    data: { type: "string" }, cache: { type: "string" }, out: { type: "string" },
    from: { type: "string" }, to: { type: "string" },
    backfill: { type: "boolean", default: false },
  } });
  if (!values.data || !values.cache || !values.out) throw new Error(
    "Usage: boatrace-strategy-candidates-eval.ts --data <TurfLab-data root> --cache <strategy output dir> --out <private output dir> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--backfill]");
  const dataRoot = resolve(values.data), cache = resolve(values.cache), out = resolve(values.out);
  if (out === process.cwd() || out.startsWith(process.cwd() + "\\") || out.startsWith(process.cwd() + "/"))
    throw new Error("Use a private output directory outside the runtime repo");
  mkdirSync(out, { recursive: true });

  const forecasts = await readJsonl<StrategyForecast>(join(cache, "forecasts.jsonl"));
  const previous = JSON.parse(readFileSync(join(cache, "report.json"), "utf8")) as { metadata?: unknown };
  console.log(`Loaded ${forecasts.length} forecasts from ${cache}`);

  // Load results. No Sync-TurfLabData: the data repo must already be checked out at the research sha.
  const { archives } = loadArchiveInputs(dataRoot);
  const resultsMap = new Map<string, BoatResult[]>();
  const add = (id: string, r: BoatResult) => { const list = resultsMap.get(id) ?? []; if (!list.some((v) => v.evidence.fetchedAt === r.evidence.fetchedAt)) list.push(r); resultsMap.set(id, list); };
  for (const a of archives) {
    for (const r of a.records) if (r.result) add(r.id, r.result);
    for (const r of a.revisions ?? []) add(r.raceId, r.result);
  }
  if (values.backfill) {
    // Historical mode: also load backfill results (archives alone are too sparse for L1).
    const bfDir = join(dataRoot, "boatrace-research/backfill");
    const { readdirSync, existsSync } = await import("node:fs");
    if (existsSync(bfDir)) for (const file of readdirSync(bfDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      const parsed = JSON.parse(readFileSync(join(bfDir, file), "utf8")) as { races?: Array<{ id?: string; raceId?: string; result?: BoatResult }> };
      for (const r of parsed.races ?? []) { const id = r.id ?? r.raceId; if (id && r.result) add(id, r.result); }
    }
  }
  console.log(`Loaded ${resultsMap.size} race results from ${dataRoot}`);

  const specs = candidateSpecs();
  // Pre-compute decisions per candidate spec, using the same calibration rule the main CLI uses.
  const sorted = [...forecasts].sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at) || a.raceId.localeCompare(b.raceId));
  const decisions: StrategyDecision[] = [];
  for (const spec of specs) {
    const perDate = new Map<string, number[]>();
    for (const f of sorted) {
      if (f.modelId !== spec.modelId) continue;
      if (values.from && f.date < values.from) continue;
      if (values.to && f.date > values.to) continue;
      if (!perDate.has(f.date)) perDate.set(f.date, strategyCalibration(spec, f.date, forecasts));
      decisions.push(decideStrategy(spec, f, [], 30, perDate.get(f.date)));
    }
  }

  const report = evaluateStrategies(forecasts, resultsMap, specs, { from: values.from, to: values.to, frozen: decisions });
  // Strip ledgers from the saved JSON to keep the output readable.
  const stripped = { ...report, reports: report.reports.map((r) => { const { ledger, ...bankroll } = r.bankroll; return { ...r, bankroll, ledgerEntries: ledger.length }; }) };
  writeFileSync(join(out, "candidates-report.json"), JSON.stringify({
    generatedAt: new Date().toISOString(),
    cache,
    previousMetadata: previous.metadata,
    from: values.from, to: values.to, backfill: values.backfill,
    ...stripped,
  }, null, 2) + "\n");

  const md: string[] = ["# 候補戦略 L1/L2 評価（残差分析に基づく10戦略）", "",
    `生成時刻: ${new Date().toISOString()}  / 元forecasts: \`${cache}\`  / 評価期間: ${values.from ?? "開始"}〜${values.to ?? "終了"}  / backfill含む: ${values.backfill ? "はい" : "いいえ"}`,
    "",
    "研究用。評価軸・採用条件は `docs/boatrace-strategy-research.md`。個別95%区間は多重比較を補正していない。",
    "",
    "|戦略|候補|購入|実購入率|残高|未精算|純利益|回収率|回収率95%区間(日単位)|DD|最大連敗|最大払戻依存|最大払戻除外損益|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|",
    ...report.reports.map((r) => {
      const p = r.performance, b = r.bankroll, ci = p.roiDayBootstrap95;
      return `|${r.spec.id}|${r.candidates}|${b.purchased}|${pct(r.buyRate)}|${b.cash}|${b.pending}|${b.net}|${pct(p.roi)}|${ci ? ci.map(pct).join("–") : "—"}|${b.maxDrawdown}|${p.maxLosingStreak}|${pct(p.largestPayoutShare)}|${p.netWithoutLargestPayout}|`;
    }),
  ];
  writeFileSync(join(out, "candidates-report.md"), md.join("\n") + "\n");
  console.log(`Wrote ${join(out, "candidates-report.json")} and ${join(out, "candidates-report.md")}`);
}

if (process.argv[1]?.endsWith("boatrace-strategy-candidates-eval.ts")) main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.stack ?? e.message : "candidate eval failed"); process.exitCode = 1;
});
