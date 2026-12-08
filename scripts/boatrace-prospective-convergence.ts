// 競艇収束フェーズ: 2026-12-09以降の新規データを用いた独立した前向き仮想検証CLI。
// 使い方: npm run boatrace:prospective-convergence -- <TurfLab-dataパス> [--protocol path/to/protocol.json] [--out report.json]
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  evaluateConvergenceProtocol,
  type ConvergenceProtocol,
} from "../packages/shared/src/causal-research";
import { loadRichAndBaseBoatRaces } from "./boatrace-causal-research";

if (
  import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` ||
  process.argv[1]?.endsWith("boatrace-prospective-convergence.ts")
) {
  const args = process.argv.slice(2);
  const dataRoot = resolve(
    args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "../TurfLab-data",
  );
  const protoIdx = args.indexOf("--protocol");
  const protocolPath = resolve(
    protoIdx >= 0
      ? args[protoIdx + 1]
      : join(dataRoot, "research", "2026-12-08", "tri-consensus-prospective-protocol-v1.json"),
  );
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? resolve(args[outIdx + 1]) : undefined;

  const protocol = JSON.parse(readFileSync(protocolPath, "utf8")) as ConvergenceProtocol;
  const races = loadRichAndBaseBoatRaces(dataRoot);
  const report = evaluateConvergenceProtocol(races, protocol);

  console.log(`=== Boatrace Convergence Prospective Validation (${report.protocolVersion}) ===`);
  console.log(`Evaluation Start : ${report.evaluationStartDate}`);
  console.log(`Latest Eval Date : ${report.latestEvaluatedDate ?? "(none)"}`);
  console.log(`Warmup Train R   : ${report.warmupCount}`);
  console.log(`Evaluated R      : ${report.evaluatedRaces}`);
  console.log(`Primary Purchased: ${report.primaryPurchased} (Interim ${report.interimTarget}R / Final ${report.finalTarget}R)`);
  console.log(`Verdict          : ${report.verdict}`);
  console.log(`Reason           : ${report.verdictReason}`);
  if (report.halfSplits.firstHalfRoi !== null && report.halfSplits.secondHalfRoi !== null) {
    console.log(
      `Half-Split ROI   : 1st=${report.halfSplits.firstHalfRoi.toFixed(1)}% / 2nd=${report.halfSplits.secondHalfRoi.toFixed(1)}%`,
    );
  }
  console.log("");
  for (const m of report.metrics) {
    console.log(
      `- ${m.name}: ${m.purchased}/${m.evaluated} (${(m.purchaseRate * 100).toFixed(1)}%), Hit=${m.hitRate.toFixed(2)}%, ROI=${m.roi.toFixed(1)}% [${m.roiCiLow.toFixed(1)}..${m.roiCiHigh.toFixed(1)}], ExMax=${m.roiExMax.toFixed(1)}%, Net=${m.netYen}円`,
    );
  }

  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`\nSaved JSON report to ${outPath}`);
  }
}
