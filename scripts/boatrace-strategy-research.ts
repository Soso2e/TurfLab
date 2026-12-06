/** Research workspace only. Never writes runtime DB, settings, existing bankrolls or credentials. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, writeFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BoatRecord, BoatResult } from "../packages/shared/src/boatrace";
import { mergeBoatArchives, type BoatArchiveInput } from "../packages/shared/src/boatrace-research";
import { convertBackfillToBoatRecord, getStandardBenchmarkModels, mergeBackfillAndArchives, type RawBackfillRace } from "../packages/shared/src/boatrace-model-benchmark";
import { buildStrategyForecasts, evaluateStrategies } from "../packages/shared/src/boatrace-strategy-research";
import { candidateSpecs, decideStrategy, strategyCalibration, strategySpecs, STRATEGY_VERSION, type StrategyDecision, type StrategyForecast, type StrategySpec } from "../packages/shared/src/boatrace-strategy";
import { loadArchiveInputs } from "./boatrace-research-cli";

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
function immutable(path: string, value: unknown) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, json(value), { flag: "wx" }); }
export function writeResearchRows(path: string, rows: readonly unknown[]) {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx"), digest = createHash("sha256");
  let buffer = "";
  try {
    for (const row of rows) {
      const line = JSON.stringify(row) + "\n"; digest.update(line); buffer += line;
      if (buffer.length >= 1_000_000) { writeSync(fd, buffer, undefined, "utf8"); buffer = ""; }
    }
    if (buffer) writeSync(fd, buffer, undefined, "utf8");
  } finally { closeSync(fd); }
  return digest.digest("hex");
}
export async function readResearchRows<T>(path: string): Promise<T[]> {
  const rows: T[] = [];
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) if (line) rows.push(JSON.parse(line) as T);
  return rows;
}
async function fileHash(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
interface Dataset {
  races: BoatRecord[];
  results: Map<string, BoatResult[]>;
  manifest: { path: string; sha256: string; bytes: number }[];
  dataSha: string;
  archives: BoatArchiveInput[];
  assumedTimeRaces: number;
}
/** Every local data read starts with the required clean-main synchronization; failures are fatal. */
export function loadStrategyDataset(dataRoot: string, historical: boolean): Dataset {
  const script = resolve("scripts/windows/Sync-TurfLabData.ps1");
  execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-DataRepo", dataRoot], { stdio: "pipe" });
  const dataSha = execFileSync("git", ["-C", dataRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { archives, inputFiles } = loadArchiveInputs(dataRoot);
  const archiveRaces = mergeBoatArchives(archives).races;
  const backfill: BoatRecord[] = [];
  const manifest = [...inputFiles];
  const backfillDir = join(dataRoot, "boatrace-research/backfill");
  if (historical && existsSync(backfillDir)) for (const file of readdirSync(backfillDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
    const path = join(backfillDir, file), raw = readFileSync(path);
    manifest.push({ path: relative(dataRoot, path).replaceAll("\\", "/"), sha256: hash(raw), bytes: raw.length });
    const parsed = JSON.parse(raw.toString()) as { races: RawBackfillRace[] };
    for (const r of parsed.races ?? []) backfill.push(convertBackfillToBoatRecord(r));
  }
  const merged = historical ? mergeBackfillAndArchives(backfill, archiveRaces) : { races: archiveRaces, sources: { backfillOnly: 0, backfillRepaired: 0 } };
  const results = new Map<string, BoatResult[]>();
  const add = (id: string, result: BoatResult) => {
    const list = results.get(id) ?? [];
    const existing = list.find((r) => r.evidence.fetchedAt === result.evidence.fetchedAt);
    if (existing && JSON.stringify(existing) !== JSON.stringify(result)) throw new Error(`Conflicting result timestamp: ${id}`);
    if (!existing) list.push(result);
    results.set(id, list);
  };
  const backfillIds = new Set(backfill.filter((r) => merged.races.includes(r)).map((r) => r.id));
  for (const r of merged.races) if (backfillIds.has(r.id) && r.result) add(r.id, r.result);
  for (const a of archives) {
    for (const r of a.records) if (r.result && !backfillIds.has(r.id)) add(r.id, r.result);
    for (const r of a.revisions ?? []) if (!backfillIds.has(r.raceId)) add(r.raceId, r.result);
  }
  return { races: merged.races, results, manifest, dataSha, archives,
    assumedTimeRaces: merged.sources.backfillOnly + merged.sources.backfillRepaired };
}
function codeHash() {
  const files = ["scripts/boatrace-strategy-research.ts", "scripts/boatrace-research-cli.ts",
    ...readdirSync("packages/shared/src").filter((f) => f.startsWith("boatrace") && f.endsWith(".ts")).map((f) => `packages/shared/src/${f}`)];
  return hash(files.sort().map((f) => `${f}\n${hash(readFileSync(f))}`).join("\n"));
}
type Evaluation = ReturnType<typeof evaluateStrategies>;
function saveEvaluation(out: string, evaluation: Evaluation, metadata: unknown, prospective = false) {
  const reports = evaluation.reports.map((r) => {
    const { ledger, ...bankroll } = r.bankroll;
    const digest = createHash("sha256");
    for (const row of ledger) digest.update(JSON.stringify(row) + "\n");
    const ledgerPath = `ledgers/${hash(r.spec.id).slice(0, 16)}/${digest.digest("hex")}.jsonl`;
    if (!existsSync(join(out, ledgerPath))) writeResearchRows(join(out, ledgerPath), ledger);
    return { ...r, bankroll, ledgerPath };
  });
  const summary = { reports, agreement: evaluation.agreement };
  const summaryHash = hash(json(summary));
  const path = prospective ? join(out, "evaluations", `${summaryHash}.json`) : join(out, "report.json");
  if (!existsSync(path)) immutable(path, { metadata, ...summary });
  if (!prospective) writeResearchRows(join(out, "decisions.jsonl"), evaluation.decisions);
  return path;
}
function markdown(e: Evaluation, title: string) {
  return [title, "", "研究用。日次時系列検証・各戦略10万円・1R200円。順位は採用判断ではない。",
    "目標対象率は過去分布の閾値で、同点や分布変化により実購入率と異なる。existingは固定ゲート通過後の対象率。",
    "純利益は現金＋未精算原価−10万円。回収率は精算済み購入のみ。DDは資金台帳。日別は購入日への帰属。", "",
    "|戦略|候補|購入|実購入率|残高|未精算|純利益|回収率|回収率95%区間(日単位)|DD|最大連敗|最大払戻依存|最大払戻除外損益|",
    "|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|",
    ...e.reports.map((r) => {
      const p = r.performance, b = r.bankroll, ci = p.roiDayBootstrap95;
      const pct = (v: number | null) => v === null ? "—" : (v * 100).toFixed(1) + "%";
      return `|${r.spec.id}|${r.candidates}|${b.purchased}|${pct(r.buyRate)}|${b.cash}|${b.pending}|${b.net}|${pct(p.roi)}|${ci ? ci.map(pct).join("–") : "—"}|${b.maxDrawdown}|${p.maxLosingStreak}|${pct(p.largestPayoutShare)}|${p.netWithoutLargestPayout}|`;
    }), "", "多数の戦略・条件を探索した結果であり、個々の95%区間は多重比較の補正をしていない。",
    "条件別成績・見送り反実仮想は探索的。回収率100%以上の再現性には固定した戦略の未使用期間での検証が必要。", ""].join("\n");
}
interface Protocol {
  version: string;
  lockedAt: string;
  codeHash: string;
  dataSha: string;
  minProspectiveRaces: number;
  specs: StrategySpec[];
  manifest: Dataset["manifest"];
  baselineHash: string;
}
interface Packet { protocolHash: string; forecasts: StrategyForecast[]; decisions: StrategyDecision[]; inputHash: string }
export function readStrategyPackets(out: string, protocolHash: string, lockedAt: string) {
  const dir = join(out, "forward");
  const packets: Packet[] = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))) : [];
  for (const p of packets) {
    if (p.protocolHash !== protocolHash) throw new Error("Forward protocol mismatch");
    const input = readFileSync(join(out, "inputs", `race-${p.inputHash}.json`));
    if (hash(input) !== p.inputHash) throw new Error("Forward input hash mismatch");
    for (const f of p.forecasts) if (!(Date.parse(f.at) > Date.parse(lockedAt) && Date.parse(f.at) < Date.parse(f.cutoff)))
      throw new Error("Forward forecast outside locked pre-cutoff period");
  }
  const ids = packets.flatMap((p) => p.forecasts.map((f) => `${f.raceId}|${f.modelId}`));
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate prospective forecast");
  return packets;
}
async function liveArchive(runtimeRepo: string) {
  const vars = readFileSync(join(runtimeRepo, "workers/api/.dev.vars"), "utf8");
  const token = /^API_TOKEN="([A-Za-z0-9_-]+)"\r?$/m.exec(vars)?.[1];
  if (!token) throw new Error("Local API credential unavailable");
  const date = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  const res = await fetch(`http://127.0.0.1:8787/api/boatrace/archive?date=${date}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Local archive API returned ${res.status}`);
  const raw = await res.text();
  const archive = JSON.parse(raw) as BoatArchiveInput;
  if (archive.date !== date || !Array.isArray(archive.records) || archive.records.some((r) => r.date !== date)) throw new Error("Invalid live archive");
  return { raw, archive: { ...archive, file: "live-api" } };
}
function addLive(data: Dataset, archive: BoatArchiveInput) {
  data.races = mergeBoatArchives([...data.archives, archive]).races;
  for (const r of [...archive.records.flatMap((r) => r.result ? [{ raceId: r.id, result: r.result }] : []), ...(archive.revisions ?? [])]) {
    const list = data.results.get(r.raceId) ?? [];
    if (!list.some((v) => JSON.stringify(v) === JSON.stringify(r.result))) list.push(r.result);
    data.results.set(r.raceId, list);
  }
}

export async function strategyCli() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    data: { type: "string" }, out: { type: "string" }, from: { type: "string" }, to: { type: "string" },
    historical: { type: "boolean", default: false }, runtime: { type: "string" },
    cache: { type: "string" }, candidates: { type: "boolean", default: false },
  } });
  const command = positionals[0];
  if (!["backtest", "rescore", "lock", "capture", "forward-report"].includes(command) || !values.data || !values.out)
    throw new Error("Usage: boatrace-strategy-research.ts backtest|lock|capture|forward-report --data <clean-main-checkout> --out <private-dir> [--historical] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--runtime <runtime-repo>]");
  for (const date of [values.from, values.to]) if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)))) throw new Error("Invalid date");
  if (values.from && values.to && values.from > values.to) throw new Error("Invalid date range");
  const out = resolve(values.out), dataRoot = resolve(values.data);
  if ([dataRoot, process.cwd()].some((p) => out === p || out.startsWith(p + "\\") || out.startsWith(p + "/")))
    throw new Error("Use a private output directory outside both Git checkouts");
  const lockPath = join(out, "protocol.json");
  const data = loadStrategyDataset(dataRoot, values.historical);
  const models = getStandardBenchmarkModels();
  const specs = [...strategySpecs(models.map((m) => m.id)), ...(values.candidates ? candidateSpecs() : [])];
  const source = { dataSha: data.dataSha, codeHash: codeHash(), manifest: data.manifest, assumedTimeRaces: data.assumedTimeRaces };
  const progress = (date: string, training: number, forecasts: number) => console.log(`${date}: training=${training}, forecasts=${forecasts}`);
  if (command === "rescore") {
    if (!values.cache) throw new Error("rescore requires --cache <previous-backtest-dir>");
    const cache = resolve(values.cache);
    const previous = JSON.parse(readFileSync(join(cache, "report.json"), "utf8")) as { metadata: unknown; decisions?: StrategyDecision[] };
    const forecastsPath = join(cache, existsSync(join(cache, "forecasts.jsonl")) ? "forecasts.jsonl" : "forecasts.json");
    const forecasts = forecastsPath.endsWith(".jsonl") ? await readResearchRows<StrategyForecast>(forecastsPath) : JSON.parse(readFileSync(forecastsPath, "utf8")) as StrategyForecast[];
    const frozen = previous.decisions ?? await readResearchRows<StrategyDecision>(join(cache, "decisions.jsonl"));
    const report = evaluateStrategies(forecasts, data.results, specs, { from: values.from, to: values.to, frozen });
    saveEvaluation(out, report, { ...source, retrospective: true, forecastingSource: previous.metadata,
      forecastFileHash: await fileHash(forecastsPath), frozenDecisions: true, metricsOnlyRescore: true });
    writeFileSync(join(out, "report.md"), markdown(report, "# 保存済み戦略判断の再集計"), { flag: "wx" });
    console.log(`Rescored immutable forecasts/decisions: ${forecasts.length} forecasts, ${report.reports.length} strategies`);
    return;
  }
  if (command === "backtest" || command === "lock") {
    if (command === "lock" && (values.historical || existsSync(lockPath))) throw new Error("Lock requires archive-only inputs and a new output directory");
    const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
    const to = values.to ?? new Date(Date.parse(`${today}T00:00:00+09:00`) - 1).toISOString().slice(0, 10);
    const built = buildStrategyForecasts(data.races.filter((r) => r.date <= to), data.results, { to, models, progress });
    if (command === "lock") {
      if (to >= today) throw new Error("Prospective calibration must end before today");
      const baseline = json(built.forecasts);
      immutable(join(out, "baseline.json"), built.forecasts);
      immutable(lockPath, { version: STRATEGY_VERSION, lockedAt: new Date().toISOString(), codeHash: source.codeHash,
        dataSha: data.dataSha, minProspectiveRaces: 500, specs, manifest: data.manifest, baselineHash: hash(baseline) } satisfies Protocol);
      console.log(`Locked ${specs.length} strategies; future capture only. ${lockPath}`);
    } else {
      mkdirSync(out, { recursive: true });
      const forecastFileHash = writeResearchRows(join(out, "forecasts.jsonl"), built.forecasts);
      const report = evaluateStrategies(built.forecasts, data.results, specs, { from: values.from, to });
      const metadata = { ...source, retrospective: true, historicalTimingAssumed: values.historical,
        warning: "Development replay; not untouched prospective evidence. Multiple comparisons are unadjusted.", audit: built.audit, forecastFileHash };
      saveEvaluation(out, report, metadata);
      writeFileSync(join(out, "report.md"), markdown(report, "# 競艇モデル×購入戦略の時系列比較"), { flag: "wx" });
      console.log(`Saved ${report.reports.length} strategies; forecasts=${built.forecasts.length}; assumed-time races=${data.assumedTimeRaces}`);
    }
    return;
  }
  if (values.historical) throw new Error("Prospective mode forbids assumed historical timestamps");
  const protocolRaw = readFileSync(lockPath, "utf8"), protocol = JSON.parse(protocolRaw) as Protocol;
  if (protocol.version !== STRATEGY_VERSION || protocol.codeHash !== source.codeHash) throw new Error("Frozen source changed; create a new protocol instead of modifying this one");
  const baselineRaw = readFileSync(join(out, "baseline.json"), "utf8");
  if (hash(baselineRaw) !== protocol.baselineHash) throw new Error("Baseline hash mismatch");
  const baseline = JSON.parse(baselineRaw) as StrategyForecast[];
  const protocolHash = hash(protocolRaw);
  let packets = readStrategyPackets(out, protocolHash, protocol.lockedAt);
  if (values.runtime) {
    const live = await liveArchive(resolve(values.runtime)); addLive(data, live.archive);
    const snapshotPath = join(out, "inputs", `${hash(json(live.archive))}.json`);
    if (!existsSync(snapshotPath)) immutable(snapshotPath, live.archive);
  }
  if (command === "capture") {
    const mutex = join(out, ".capture-lock");
    mkdirSync(mutex); // Concurrent/stale capture locks fail closed; no automatic lock stealing.
    try {
      packets = readStrategyPackets(out, protocolHash, protocol.lockedAt);
      const history = [...baseline, ...packets.flatMap((p) => p.forecasts)];
      const captured = new Set(packets.flatMap((p) => p.forecasts.map((f) => f.raceId)));
      const now = new Date().toISOString();
      const today = new Date(Date.parse(now) + 9 * 3_600_000).toISOString().slice(0, 10);
      if (Date.parse(now) <= Date.parse(protocol.lockedAt)) throw new Error("Capture predates protocol lock");
      const upcoming = data.races.some((r) => !captured.has(r.id) && r.date === today && r.cutoff &&
        Date.parse(r.cutoff) > Date.parse(now) && Date.parse(r.cutoff) - Date.parse(now) <= 180_000);
      const built = upcoming ? buildStrategyForecasts(data.races, data.results, { from: today, to: today, captureAt: now, historical: history, models, progress }) : { forecasts: [] as StrategyForecast[] };
      const ids = [...new Set(built.forecasts.map((f) => f.raceId))].filter((id) => !captured.has(id));
      const calibrations = new Map(protocol.specs.map((s) => [s.id, strategyCalibration(s, today, history)]));
      let count = 0;
      for (const id of ids) {
        const at = new Date().toISOString();
        const forecasts = built.forecasts.filter((f) => f.raceId === id).map((f) => ({ ...f, at }));
        if (forecasts.some((f) => Date.parse(f.cutoff) <= Date.parse(at))) continue;
        const decisions = forecasts.flatMap((f) => protocol.specs.filter((s) => s.modelId === f.modelId).map((s) => decideStrategy(s, f, [], 30, calibrations.get(s.id))));
        const input = data.races.find((r) => r.id === id)!;
        const inputHash = hash(json(input));
        const inputPath = join(out, "inputs", `race-${inputHash}.json`);
        if (!existsSync(inputPath)) immutable(inputPath, input);
        immutable(join(out, "forward", `${hash(id)}.json`), { protocolHash, forecasts, decisions, inputHash } satisfies Packet);
        count++;
      }
      console.log(`Captured ${count} new races before cutoff; existing=${captured.size}`);
    } finally { rmdirSync(mutex); }
    packets = readStrategyPackets(out, protocolHash, protocol.lockedAt);
  }
  const forecasts = packets.flatMap((p) => p.forecasts);
  const report = evaluateStrategies(forecasts, data.results, protocol.specs, { frozen: packets.flatMap((p) => p.decisions) });
  const observed = new Set(forecasts.filter((f) => (data.results.get(f.raceId) ?? []).some((r) => r.status === "official" && Object.keys(r.payouts).length > 0)).map((f) => f.raceId)).size;
  const path = saveEvaluation(out, report, { protocolHash, source, prospective: true, observedRaces: observed,
    sufficientSample: observed >= protocol.minProspectiveRaces }, true);
  writeFileSync(join(out, "forward-latest.md"), markdown(report, `# 前向き評価（${observed}/500R、採用判断なし）`));
  console.log(`Prospective evaluation: ${observed}/500 races. ${path}`);
}
if (process.argv[1]?.endsWith("boatrace-strategy-research.ts")) strategyCli().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Strategy research failed"); process.exitCode = 1;
});
