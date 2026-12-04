// 競艇モデル群の全過去データ（backfill + archive 統合）時系列ベンチマークCLI。
// 使い方: node scripts/run-tool.mjs tsx scripts/boatrace-model-benchmark.ts <TurfLab-dataのパス> [--from YYYY-MM-DD] [--out file.json]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BoatRecord } from "../packages/shared/src/boatrace";
import { mergeBoatArchives } from "../packages/shared/src/boatrace-research";
import {
  convertBackfillToBoatRecord,
  formatBenchmarkMarkdown,
  getStandardBenchmarkModels,
  mergeBackfillAndArchives,
  runModelBenchmark,
  type RawBackfillRace,
} from "../packages/shared/src/boatrace-model-benchmark";
import { loadArchiveInputs } from "./boatrace-research-cli";

export function loadAllBoatRaces(dataRoot: string): {
  races: BoatRecord[];
  backfillCount: number;
  archiveCount: number;
  sources: { backfillOnly: number; archivePreferred: number; backfillRepaired: number };
} {
  const backfillDir = join(dataRoot, "boatrace-research", "backfill");
  const backfillRaces: BoatRecord[] = [];
  if (existsSync(backfillDir)) {
    for (const file of readdirSync(backfillDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      const parsed = JSON.parse(readFileSync(join(backfillDir, file), "utf8")) as { races?: RawBackfillRace[] };
      for (const r of parsed.races ?? []) {
        backfillRaces.push(convertBackfillToBoatRecord(r));
      }
    }
  }

  let archiveRaces: BoatRecord[] = [];
  const boatraceDir = join(dataRoot, "boatrace");
  if (existsSync(boatraceDir)) {
    const { archives, missingDays } = loadArchiveInputs(dataRoot);
    archiveRaces = mergeBoatArchives(archives, missingDays).races;
  }

  const merged = mergeBackfillAndArchives(backfillRaces, archiveRaces);
  return {
    races: merged.races,
    backfillCount: backfillRaces.length,
    archiveCount: archiveRaces.length,
    sources: merged.sources,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("boatrace-model-benchmark.ts")) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const fromIdx = args.indexOf("--from");
  const evalFrom = fromIdx >= 0 ? args[fromIdx + 1] : undefined;
  const dataRoot = resolve(args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "../TurfLab-data");

  const loaded = loadAllBoatRaces(dataRoot);
  const models = getStandardBenchmarkModels();
  const report = runModelBenchmark(loaded.races, models, { evalFrom });

  console.log(`Loaded races: ${loaded.races.length} (backfill=${loaded.backfillCount}, archive=${loaded.archiveCount}, sources=${JSON.stringify(loaded.sources)})`);
  console.log(formatBenchmarkMarkdown(report, models));

  if (outPath) {
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2), "utf8");
    console.log(`\nSaved JSON report to ${resolve(outPath)}`);
  }
}
