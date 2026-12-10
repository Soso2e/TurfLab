import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BoatRecord } from "../packages/shared/src/boatrace";
import { settleB11 } from "../packages/shared/src/boatrace-b11";
import { HYDROENS_SELECTION_VERSION, selectHydroEnsRace } from "../packages/shared/src/hydroens-selection";
import type { ShadowPredictionRecord } from "../workers/api/src/boatrace-collector";

const FORWARD_FROM = "2026-12-12";
const MIN_SELECTED = 500;
const MIN_DAYS = 10;
const [mode, directory] = process.argv.slice(2);
if ((mode !== "replay" && mode !== "forward") || !directory) {
  throw new Error("Usage: node scripts/run-tool.mjs tsx scripts/hydroens-selection-report.ts <replay|forward> <daily-archive-directory>");
}

interface Archive {
  version: string;
  date: string;
  records: BoatRecord[];
  shadowPredictions: ShadowPredictionRecord[];
}

type Outcome = Extract<ReturnType<typeof settleB11>, { state: "settled" }>;
type Exclusions = { invalidFreeze: number; pending: number; missingOfficialPayout: number; missingDecision: number };
type Day = {
  date: string;
  sha256: string;
  scheduled: number;
  excluded: Exclusions;
} & Record<"all" | "agreement" | "legacy" | "skipped", ReturnType<typeof summarize>>;

function summarize(outcomes: Outcome[]) {
  const stake = outcomes.reduce((sum, row) => sum + row.stake, 0);
  const payout = outcomes.reduce((sum, row) => sum + row.payout, 0);
  const refund = outcomes.reduce((sum, row) => sum + row.refund, 0);
  const paidRaces = outcomes.filter(row => row.payout > 0).length;
  const biggest = outcomes.reduce<Outcome | undefined>(
    (max, row) => !max || row.payout + row.refund > max.payout + max.refund ? row : max, undefined,
  );
  return {
    count: outcomes.length, paidRaces, stake, payout, refund, net: payout + refund - stake,
    roi: stake ? (payout + refund) / stake : null,
    roiExcludingBestRace: biggest && stake > biggest.stake
      ? (payout + refund - biggest.payout - biggest.refund) / (stake - biggest.stake) : null,
  };
}

const data = { all: [] as Outcome[], agreement: [] as Outcome[], legacy: [] as Outcome[], skipped: [] as Outcome[] };
const days: Day[] = [];
for (const file of readdirSync(directory).sort()) {
  if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(file)) continue;
  const date = file.slice(0, -5);
  if (mode === "replay" ? date < "2026-12-08" || date >= "2026-12-11" : date < FORWARD_FROM) continue;
  const bytes = readFileSync(join(directory, file));
  const archive = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as Archive;
  if (archive.version !== "boatrace-archive-v1" || archive.date !== date) throw new Error(`Invalid archive: ${file}`);
  const frozen = new Map(archive.shadowPredictions.map(record => [record.raceId, record]));
  if (frozen.size !== archive.shadowPredictions.length || new Set(archive.records.map(row => row.id)).size !== archive.records.length) {
    throw new Error(`Duplicate race: ${file}`);
  }
  const day = { all: [] as Outcome[], agreement: [] as Outcome[], legacy: [] as Outcome[], skipped: [] as Outcome[] };
  const excluded = { invalidFreeze: 0, pending: 0, missingOfficialPayout: 0, missingDecision: 0 };
  for (const race of archive.records) {
    const prediction = frozen.get(race.id);
    const raceCutoff = Date.parse(race.freeze?.cutoff ?? race.cutoff ?? "");
    if (!prediction || race.date !== date || prediction.date !== date || !(
      Date.parse(prediction.frozenAt) < Math.min(raceCutoff, Date.parse(prediction.cutoff))
    )) {
      excluded.invalidFreeze++;
      continue;
    }
    const replayed = selectHydroEnsRace(prediction);
    const decision = mode === "replay" ? replayed : prediction.hydroEnsSelection;
    const tickets = prediction.predictions.HydroEns?.tickets;
    if (!decision || decision.version !== HYDROENS_SELECTION_VERSION || !tickets || !replayed ||
        decision.selected !== replayed.selected || decision.reason !== replayed.reason || !prediction.selection) {
      excluded.missingDecision++;
      continue;
    }
    const result = settleB11([...tickets], race.result);
    if (result.state !== "settled") {
      excluded[result.state === "pending" ? "pending" : "missingOfficialPayout"]++;
      continue;
    }
    day.all.push(result);
    day[decision.selected ? "agreement" : "skipped"].push(result);
    if (prediction.selection.recommended) day.legacy.push(result);
  }
  for (const key of ["all", "agreement", "legacy", "skipped"] as const) {
    for (const outcome of day[key]) data[key].push(outcome);
  }
  days.push({
    date, sha256: createHash("sha256").update(bytes).digest("hex"), scheduled: archive.records.length,
    excluded, all: summarize(day.all), agreement: summarize(day.agreement), legacy: summarize(day.legacy), skipped: summarize(day.skipped),
  });
}

// Resample the same days for both strategies so that the lift is paired.
function intervals() {
  const usable = days.filter(day => day.all.count);
  if (usable.length < MIN_DAYS || data.agreement.length < MIN_SELECTED) return null;
  let state = 20261212;
  const samples: { roi: number; liftVsAll: number; liftVsLegacy: number }[] = [];
  for (let i = 0; i < 2000; i++) {
    let allStake = 0, allReturn = 0, selectedStake = 0, selectedReturn = 0, legacyStake = 0, legacyReturn = 0;
    for (let j = 0; j < usable.length; j++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const day = usable[Math.floor(state / 2 ** 32 * usable.length)];
      allStake += day.all.stake;
      allReturn += day.all.payout + day.all.refund;
      selectedStake += day.agreement.stake;
      selectedReturn += day.agreement.payout + day.agreement.refund;
      legacyStake += day.legacy.stake;
      legacyReturn += day.legacy.payout + day.legacy.refund;
    }
    if (selectedStake && legacyStake) {
      const roi = selectedReturn / selectedStake;
      samples.push({ roi, liftVsAll: roi - allReturn / allStake, liftVsLegacy: roi - legacyReturn / legacyStake });
    }
  }
  if (samples.length < 1950) return null;
  const bounds = (key: keyof (typeof samples)[number]) => {
    const sorted = samples.map(sample => sample[key]).sort((a, b) => a - b);
    return [sorted[Math.floor(0.025 * sorted.length)], sorted[Math.floor(0.975 * sorted.length)]];
  };
  return { roi95: bounds("roi"), liftVsAll95: bounds("liftVsAll"), liftVsLegacy95: bounds("liftVsLegacy") };
}

console.log(JSON.stringify({
  mode, version: HYDROENS_SELECTION_VERSION, minimumSelected: MIN_SELECTED, minimumDays: MIN_DAYS,
  forwardFrom: FORWARD_FROM, intervals: mode === "forward" ? intervals() : null,
  all: summarize(data.all), legacy: summarize(data.legacy), agreement: summarize(data.agreement), skipped: summarize(data.skipped), days,
}, null, 2));
