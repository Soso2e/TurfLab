// Input: dated /api/boatrace/archive JSON snapshots; never reads credentials or changes runtime state.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BoatRecord, BoatResult } from "../packages/shared/src/boatrace";
import { simulateBoatBankroll, type BankrollBet } from "../packages/shared/src/boatrace-bankroll";
import { getStandardBenchmarkModels, runModelBenchmark } from "../packages/shared/src/boatrace-model-benchmark";

const [inputArg, outArg, from = "2026-11-27", to = "2026-12-03"] = process.argv.slice(2);
if (!inputArg || !outArg || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)
  throw new Error("Usage: boatrace-bankroll-replay.ts <snapshot-dir> <output-dir> [from] [to]");
const input = resolve(inputArg), out = resolve(outArg);
if (input === out) throw new Error("Use a separate output directory");
const files = readdirSync(input).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
const races: BoatRecord[] = [];
const results = new Map<string, BoatResult[]>();
const selected = new Set<string>();
const manifest: { file: string; sha256: string; bytes: number }[] = [];
const frozen: { raceId: string; frozenAt: string; cutoff: string;
  predictions: Record<string, { tickets: string[] }> }[] = [];
const seen = new Set<string>();
for (const file of files) {
  if (file.slice(0, 10) > to) continue;
  const raw = readFileSync(join(input, file));
  const archive = JSON.parse(raw.toString("utf8")) as {
    date: string; records: BoatRecord[]; autoBets?: { race_id: string }[];
    revisions?: { raceId: string; result: BoatResult }[]; shadowPredictions?: typeof frozen;
  };
  if (archive.date !== file.slice(0, 10)) throw new Error("Archive date mismatch");
  manifest.push({ file, sha256: createHash("sha256").update(raw).digest("hex"), bytes: raw.length });
  for (const race of archive.records) {
    if (seen.has(race.id) || race.date !== archive.date) throw new Error("Duplicate/mismatched race");
    seen.add(race.id); races.push(race);
    results.set(race.id, race.result ? [race.result] : []);
  }
  for (const revision of archive.revisions ?? []) results.get(revision.raceId)?.push(revision.result);
  for (const bet of archive.autoBets ?? []) selected.add(bet.race_id);
  frozen.push(...archive.shadowPredictions ?? []);
}
const modelIds = ["B13v3Ex", "B13v4", "B13v4-Head", "B13Ens", "B13Ens-Sel", "B13v2Pre", "B13"];
const models = getStandardBenchmarkModels().filter((m) => modelIds.includes(m.id));
const bets = new Map(models.map((m) => [m.id, [] as BankrollBet[]]));
const evaluated: string[] = [];
console.log(`Archive-only replay: ${races.length} input races, ${from}..${to}, ${models.length} models`);
const benchmark = runModelBenchmark(races, models, { evalFrom: from, onPredictions(race, picks) {
  evaluated.push(race.id);
  for (const pick of picks) {
    if (pick.skipped) continue;
    bets.get(pick.modelId)!.push({ raceId: race.id,
      // Hypothetical order immediately before the deadline; not an actual frozen forecast.
      boughtAt: new Date(Date.parse(race.cutoff!) - 1).toISOString(),
      tickets: pick.tickets, stakePerTicket: pick.stakePerTicket, results: results.get(race.id) ?? [] });
  }
} });
const replay = Object.fromEntries(models.map((m) => {
  const all = bets.get(m.id)!;
  return [m.id, { all: simulateBoatBankroll(all),
    recordedSelection: simulateBoatBankroll(all.filter((b) => selected.has(b.raceId))) }];
}));
// A separate cohort uses only predictions actually saved before each race.
const frozenIds = ["B13v2Pre", "B13"];
const frozenBets = new Map(frozenIds.map((id) => [id, [] as BankrollBet[]]));
for (const record of frozen) {
  const race = races.find((r) => r.id === record.raceId);
  if (!race || race.date < from || !Number.isFinite(Date.parse(record.frozenAt)) ||
    Date.parse(record.frozenAt) >= Date.parse(record.cutoff) ||
    Date.parse(record.frozenAt) >= Date.parse(race.cutoff ?? "") ||
    !frozenIds.every((id) => record.predictions[id])) continue;
  for (const id of frozenIds) frozenBets.get(id)!.push({ raceId: race.id,
    boughtAt: record.frozenAt, tickets: record.predictions[id].tickets,
    stakePerTicket: 100, results: results.get(race.id) ?? [] });
}
const frozenReport = Object.fromEntries(frozenIds.map((id) => [id, simulateBoatBankroll(frozenBets.get(id)!)]));
const report = { generatedAt: new Date().toISOString(), inputKind: "live-api-archive-snapshots",
  from, to, initialBankroll: 100_000, stakePerRace: 200, manifest,
  evaluatedRaces: evaluated.length, selectedEvaluatedRaces: evaluated.filter((id) => selected.has(id)).length,
  limitations: [
    "Candidate replay is retrospective model development, not an untouched prospective test.",
    "No backfill or synthetic acquisition timestamps. Training labels must be observed before each evaluation day.",
    "Selection reuses recorded funded race IDs; it does not simulate a new race-selection policy.",
    "Settlement uses observed result revisions and cash deltas, possibly later than actual publication.",
    "Pending stakes are reserved at cost, not guaranteed recoverable value. No borrowing or top-ups.",
    "Historical odds/liquidity and pre-cutoff ticket availability are not independently revalidated.",
  ], dailyTraining: benchmark.daily.map((d) => ({ date: d.date, trainingCount: d.trainingCount, evaluated: d.evaluatedRaces })),
  replay, frozen: frozenReport };
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
const rows: string[] = ["# 10万円・競艇モデル資金シミュレーション", "",
  `対象 ${from}〜${to}。実収集アーカイブのみ。候補モデルは過去日の結果だけで日次再学習した再計算。`,
  "初期資金100,000円、2点各100円、追加入金なし。購入時に引落、結果取得時に払戻・返還、訂正は差額精算。", "",
  "|購入条件|モデル|購入R|的中R|残高|損益|回収率|未精算資金|最大DD|残高不足見送り|",
  "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|"];
for (const mode of ["all", "recordedSelection"] as const) for (const id of modelIds) {
  const s = replay[id][mode];
  rows.push(`|${mode}|${id}|${s.purchased}|${s.hits}|${s.cash}|${s.net}|${s.roi === null ? "—" : (s.roi * 100).toFixed(1) + "%"}|${s.pending}|${s.maxDrawdown}|${s.insufficient}|`);
}
rows.push("", "最大DDは現金＋未精算購入額を用いた資産額のピークからの下落幅。実購入レース再利用は当時の選定条件に依存。",
  "候補モデルの設計にこの期間が使われた可能性があり、独立検証ではない。収益性や本番昇格の証明にはしない。",
  "長期バックフィルと当時凍結済み予測を混在させていない。詳細・日次学習数・入力SHA256・全入出金はreport.json。", "");
writeFileSync(join(out, "report.md"), rows.join("\n"));
console.log(rows.join("\n"));
console.log(`Saved ${join(out, "report.json")}`);
