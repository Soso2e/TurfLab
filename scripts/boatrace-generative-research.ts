// 競艇レース展開・確率的生成モデル(GenMC)・SimRace-v2・3独立パラダイム統合検証CLI（研究専用・本番非干渉）。
// 使い方: npm run boatrace:generative-research -- <TurfLab-dataパス> [--mode rich|base] [--out file.md]
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatTriParadigmMarkdown,
  runTriParadigmBenchmark,
  type CausalPlMode,
} from "../packages/shared/src/causal-research";
import { loadRichAndBaseBoatRaces } from "./boatrace-causal-research";

if (
  import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` ||
  process.argv[1]?.endsWith("boatrace-generative-research.ts")
) {
  const args = process.argv.slice(2);
  const modeIdx = args.indexOf("--mode");
  const mode = (modeIdx >= 0 ? args[modeIdx + 1] : "rich") as CausalPlMode;
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const dataRoot = resolve(
    args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "../TurfLab-data",
  );

  const races = loadRichAndBaseBoatRaces(dataRoot);
  const validRich = races.filter((r) => r.hasRichRacelist && r.outcome && r.exhibition).length;
  const validBase = races.filter((r) => r.outcome && r.exhibition).length;
  console.log(`Loaded total=${races.length} (valid base=${validBase}, valid rich=${validRich})`);

  const t0 = Date.now();
  const report = runTriParadigmBenchmark(races, {
    mode,
    warmupDays: 7,
    metricLearnUntil: "2026-11-12",
    splits: [
      { label: "Discovery (開発期間)", from: "2026-10-27", to: "2026-11-12" },
      { label: "Val-1 (調整検証期間)", from: "2026-11-13", to: "2026-11-27" },
      { label: "Holdout (完全未使用10日間)", from: "2026-11-28", to: "2026-12-07" },
    ],
  });

  const md = `## Generative MC & Tri-Paradigm Benchmark (mode=${mode}, ${((Date.now() - t0) / 1000).toFixed(1)}s)\n\n${formatTriParadigmMarkdown(report)}`;
  console.log("\n" + md);

  if (outPath) {
    writeFileSync(resolve(outPath), md + "\n", "utf8");
    console.log(`Saved markdown report to ${resolve(outPath)}`);
  }
}
