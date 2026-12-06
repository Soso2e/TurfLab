/**
 * 残差分析: 固定済み戦略出力の損益を場・配当帯・艇数・1号艇級別・時間帯で再集計する。
 * 既存の forecasts.jsonl / decisions.jsonl / ledgers は読取のみ。新しい予測・判断は行わない。
 * `rescore` と異なり、評価軸を追加するだけで `outcome()` の仕様は現行と同一。
 */
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { BoatResult } from "../packages/shared/src/boatrace";
import { mergeBoatArchives } from "../packages/shared/src/boatrace-research";
import { loadArchiveInputs } from "./boatrace-research-cli";
import { resultAt } from "../packages/shared/src/boatrace-strategy-research";
import type { StrategyDecision, StrategyForecast } from "../packages/shared/src/boatrace-strategy";

async function readJsonl<T>(path: string): Promise<T[]> {
  const rows: T[] = [];
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity }))
    if (line) rows.push(JSON.parse(line) as T);
  return rows;
}

function payoutBand(yen: number | null): string {
  if (yen === null) return "none";
  if (yen < 1000) return "0-1k";
  if (yen < 2000) return "1k-2k";
  if (yen < 5000) return "2k-5k";
  if (yen < 10_000) return "5k-10k";
  if (yen < 20_000) return "10k-20k";
  if (yen < 50_000) return "20k-50k";
  return "50k+";
}

function timeOfDayJst(cutoffIso: string | null | undefined): string {
  if (!cutoffIso) return "unknown";
  const m = /T(\d{2}):/.exec(cutoffIso);
  if (!m) return "unknown";
  const h = Number(m[1]);
  if (h <= 10) return "morning";
  if (h <= 14) return "noon";
  if (h <= 17) return "afternoon";
  return "night";
}

/** 本番と同じ会計規則で損益を再計算する。StrategyForecast.at より新しい結果のみ採用。 */
function outcome(f: StrategyForecast, result: BoatResult | undefined) {
  if (!result || !(Date.parse(result.evidence.fetchedAt) > Date.parse(f.at))) return null;
  if (result.status === "official" && !Object.keys(result.payouts).length && !result.special) return null;
  if (!f.tickets.length) return null;
  const unit = 200 / f.tickets.length;
  let payout = 0, refund = 0;
  for (const t of f.tickets) {
    if (result.status === "void" || t.split("-").some((b) => result.refundBoats.includes(Number(b)))) refund += unit;
    else payout += ((result.payouts[t] ?? 0) + (result.special && !result.special.winning.includes(t) ? result.special.per100 : 0)) * unit / 100;
  }
  const normal = result.status === "official" && !result.special && !result.refundBoats.length;
  return { payout, refund, net: payout + refund - 200, normal, result };
}

interface CellAgg { bought: number; settled: number; hits: number; stake: number; payout: number; refund: number; net: number }
const emptyCell = (): CellAgg => ({ bought: 0, settled: 0, hits: 0, stake: 0, payout: 0, refund: 0, net: 0 });
function addCell(a: CellAgg, b: Omit<CellAgg, "bought" | "settled" | "hits"> & { hit: boolean; settled: boolean }) {
  a.bought += 1;
  if (b.settled) a.settled += 1;
  if (b.hit) a.hits += 1;
  a.stake += b.stake; a.payout += b.payout; a.refund += b.refund; a.net += b.net;
}

async function residualCli() {
  const { values } = parseArgs({ options: {
    data: { type: "string" }, cache: { type: "string" }, out: { type: "string" },
  } });
  if (!values.data || !values.cache || !values.out) {
    throw new Error("Usage: boatrace-strategy-residual.ts --data <TurfLab-data root> --cache <strategy output dir (e.g. archive-v4)> --out <private output dir>");
  }
  const dataRoot = resolve(values.data), cache = resolve(values.cache), outDir = resolve(values.out);
  if (outDir === process.cwd() || outDir.startsWith(process.cwd() + "\\") || outDir.startsWith(process.cwd() + "/"))
    throw new Error("Use a private output directory outside the runtime repo");
  mkdirSync(outDir, { recursive: true });

  const forecasts = await readJsonl<StrategyForecast>(join(cache, "forecasts.jsonl"));
  const decisions = await readJsonl<StrategyDecision>(join(cache, "decisions.jsonl"));
  const previous = JSON.parse(readFileSync(join(cache, "report.json"), "utf8")) as { metadata?: { dataSha?: string; codeHash?: string } };
  console.log(`Loaded ${forecasts.length} forecasts, ${decisions.length} decisions from ${cache}`);

  const { archives } = loadArchiveInputs(dataRoot);
  const races = mergeBoatArchives(archives).races;
  const resultsMap = new Map<string, BoatResult[]>();
  for (const a of archives) {
    for (const r of a.records) if (r.result) (resultsMap.get(r.id) ?? resultsMap.set(r.id, []).get(r.id)!).push(r.result);
    for (const r of a.revisions ?? []) (resultsMap.get(r.raceId) ?? resultsMap.set(r.raceId, []).get(r.raceId)!).push(r.result);
  }
  const raceById = new Map(races.map((r) => [r.id, r] as const));
  const forecastByKey = new Map(forecasts.map((f) => [`${f.raceId}|${f.modelId}`, f] as const));

  const strategyByModel = new Map<string, string>(); // strategyId -> modelId derived from id prefix
  for (const d of decisions) {
    const [modelId] = d.strategyId.split("/");
    strategyByModel.set(d.strategyId, modelId);
  }

  type Dim = "venue" | "payoutBand" | "fieldSize" | "boat1Grade" | "timeOfDay" | "sigma" | "scenario";
  type DimTable = Map<string, CellAgg>;
  interface StrategyResidual {
    strategyId: string;
    modelId: string;
    overall: CellAgg;
    dims: Record<Dim, DimTable>;
    cross: { venueXBand: DimTable; gradeXBand: DimTable };
  }
  const residuals = new Map<string, StrategyResidual>();
  const skippedMissing: Record<string, number> = {};

  for (const d of decisions) {
    if (!d.buy) continue;
    const modelId = strategyByModel.get(d.strategyId)!;
    const f = forecastByKey.get(`${d.raceId}|${modelId}`);
    if (!f) { skippedMissing.noForecast = (skippedMissing.noForecast ?? 0) + 1; continue; }
    const race = raceById.get(d.raceId);
    if (!race) { skippedMissing.noRace = (skippedMissing.noRace ?? 0) + 1; continue; }
    const result = resultAt(resultsMap.get(d.raceId) ?? [], "9999-01-01T00:00:00Z");
    const oc = outcome(f, result);
    const settled = oc !== null;
    const stake = 200, payout = oc?.payout ?? 0, refund = oc?.refund ?? 0, net = oc?.net ?? 0;
    const normal = oc?.normal ?? false;
    const winOrder = normal && result ? result.finishes.slice(0, 3).map((x) => x.boat).join("-") : null;
    const winPayout = winOrder && result ? (result.payouts[winOrder] ?? null) : null;
    const hit = normal && Boolean(winOrder && f.tickets.includes(winOrder));
    const fieldSize = result ? 6 - (result.refundBoats?.length ?? 0) : 6;
    const band = settled && normal ? payoutBand(winPayout) : "unsettled";
    const tod = timeOfDayJst(f.cutoff ?? race.cutoff ?? null);
    const conds = new Map(f.conditions.map((c) => c.split(":") as [string, string]));
    const boat1 = conds.get("boat1") ?? "unknown";
    const sigma = conds.get("sigma") ?? "unknown";
    const scenario = conds.get("scenario") ?? "unknown";

    let r = residuals.get(d.strategyId);
    if (!r) {
      r = { strategyId: d.strategyId, modelId, overall: emptyCell(),
        dims: { venue: new Map(), payoutBand: new Map(), fieldSize: new Map(), boat1Grade: new Map(), timeOfDay: new Map(), sigma: new Map(), scenario: new Map() },
        cross: { venueXBand: new Map(), gradeXBand: new Map() } };
      residuals.set(d.strategyId, r);
    }
    const bucket = (table: DimTable, key: string) => {
      let c = table.get(key);
      if (!c) { c = emptyCell(); table.set(key, c); }
      addCell(c, { stake, payout, refund, net, hit, settled });
    };
    addCell(r.overall, { stake, payout, refund, net, hit, settled });
    bucket(r.dims.venue, race.venue);
    bucket(r.dims.payoutBand, band);
    bucket(r.dims.fieldSize, String(fieldSize));
    bucket(r.dims.boat1Grade, boat1);
    bucket(r.dims.timeOfDay, tod);
    bucket(r.dims.sigma, sigma);
    bucket(r.dims.scenario, scenario);
    bucket(r.cross.venueXBand, `${race.venue}|${band}`);
    bucket(r.cross.gradeXBand, `${boat1}|${band}`);
  }

  // Export JSON
  const asRows = (table: DimTable) =>
    [...table.entries()].map(([key, v]) => ({ key, ...v, roi: v.stake ? v.net / v.stake : null }))
      .sort((a, b) => (b.net - a.net));
  const output = {
    generatedAt: new Date().toISOString(),
    cache,
    previousMetadata: previous.metadata,
    forecastCount: forecasts.length,
    decisionCount: decisions.length,
    skippedMissing,
    strategies: [...residuals.values()].map((r) => ({
      strategyId: r.strategyId,
      modelId: r.modelId,
      overall: { ...r.overall, roi: r.overall.stake ? r.overall.net / r.overall.stake : null },
      venue: asRows(r.dims.venue),
      payoutBand: asRows(r.dims.payoutBand),
      fieldSize: asRows(r.dims.fieldSize),
      boat1Grade: asRows(r.dims.boat1Grade),
      timeOfDay: asRows(r.dims.timeOfDay),
      sigma: asRows(r.dims.sigma),
      scenario: asRows(r.dims.scenario),
      venueXBand: asRows(r.cross.venueXBand),
      gradeXBand: asRows(r.cross.gradeXBand),
    })),
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "residual.json"), JSON.stringify(output, null, 2) + "\n");

  // Markdown summary: top skew cells per dimension across strategies (focus on strategies with >=100 bought and settled>0)
  const md: string[] = ["# 戦略別 残差分析（場・配当帯・艇数・1号艇級別・時間帯）", "",
    `生成時刻: ${output.generatedAt}  / 元出力: \`${cache}\`  / 戦略数: ${output.strategies.length}`,
    "",
    "探索用。個別95%区間は多重比較補正していない。n<20のセルは参照情報。採用判断ではない。", ""];
  const interesting = output.strategies.filter((s) => s.overall.bought >= 100)
    .sort((a, b) => (b.overall.roi ?? -1) - (a.overall.roi ?? -1)).slice(0, 15);
  md.push("## 全戦略トップ15（購入≥100、全体回収率降順）", "",
    "|戦略|購入|精算|的中|回収率|net|",
    "|---|---:|---:|---:|---:|---:|",
    ...interesting.map((s) => `|${s.strategyId}|${s.overall.bought}|${s.overall.settled}|${s.overall.hits}|${s.overall.roi !== null ? (s.overall.roi * 100).toFixed(1) + "%" : "—"}|${s.overall.net}|`),
    "");
  // Per-strategy drill-down for top 5 by overall ROI
  for (const s of interesting.slice(0, 5)) {
    md.push(`## ${s.strategyId}  (全体 購入${s.overall.bought} / 精算${s.overall.settled} / ROI ${s.overall.roi !== null ? (s.overall.roi * 100).toFixed(1) + "%" : "—"} / net ${s.overall.net})`, "");
    const topBy = (rows: ReturnType<typeof asRows>, label: string, n = 8) => {
      const filtered = rows.filter((r) => r.bought >= 10).sort((a, b) => (b.roi ?? -1) - (a.roi ?? -1));
      if (filtered.length === 0) return;
      md.push(`### ${label} 上位（購入≥10、回収率降順）`, "",
        "|区分|購入|精算|的中|回収率|net|",
        "|---|---:|---:|---:|---:|---:|",
        ...filtered.slice(0, n).map((r) => `|${r.key}|${r.bought}|${r.settled}|${r.hits}|${r.roi !== null ? (r.roi * 100).toFixed(1) + "%" : "—"}|${r.net}|`),
        "");
      md.push(`### ${label} 下位（購入≥10、回収率昇順）`, "",
        "|区分|購入|精算|的中|回収率|net|",
        "|---|---:|---:|---:|---:|---:|",
        ...filtered.slice(-n).reverse().map((r) => `|${r.key}|${r.bought}|${r.settled}|${r.hits}|${r.roi !== null ? (r.roi * 100).toFixed(1) + "%" : "—"}|${r.net}|`),
        "");
    };
    topBy(s.venue, "場別");
    topBy(s.payoutBand, "配当帯別");
    topBy(s.fieldSize, "艇数別", 6);
    topBy(s.boat1Grade, "1号艇級別", 5);
    topBy(s.timeOfDay, "時間帯別", 4);
    topBy(s.sigma, "σ区分別", 4);
    topBy(s.scenario, "展示シナリオ別", 6);
  }
  writeFileSync(join(outDir, "residual.md"), md.join("\n"));
  console.log(`Wrote ${join(outDir, "residual.json")}  and  ${join(outDir, "residual.md")}`);
  console.log(`Skipped: ${JSON.stringify(skippedMissing)}`);
}

if (process.argv[1]?.endsWith("boatrace-strategy-residual.ts")) residualCli().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : "Residual analysis failed"); process.exitCode = 1;
});
