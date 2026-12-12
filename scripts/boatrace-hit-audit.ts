import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BoatRecord, BoatResult, Evidence } from "../packages/shared/src/boatrace";
import { compareResearch, researchRaces } from "../packages/shared/src/boatrace-research-explorer";
import { selectHydroEnsRace } from "../packages/shared/src/hydroens-selection";
import type { ShadowPredictionRecord } from "../workers/api/src/boatrace-collector";

interface Archive {
  version: string;
  date: string;
  records: BoatRecord[];
  shadowPredictions: ShadowPredictionRecord[];
  autoBets: { race_id: string; payout: number | null }[];
}

const [directory, from, through, payoutFile] = process.argv.slice(2);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
if (!directory || !datePattern.test(from ?? "") || !datePattern.test(through ?? "") || from > through) {
  throw new Error("Usage: node scripts/run-tool.mjs tsx scripts/boatrace-hit-audit.ts <archive-dir> <from> <through> [verified-payouts.json]");
}

const payoutBytes = payoutFile ? readFileSync(payoutFile) : null;
const supplements = payoutBytes
  ? JSON.parse(payoutBytes.toString("utf8").replace(/^\uFEFF/, "")) as Record<string, {
    payouts: BoatResult["researchPayouts"]; evidence: Evidence;
  }>
  : {};
const models = ["HydroEns", "Hydro", "B13v3Ex"];
const kinds = ["trifecta", "exacta", "trio"] as const;
const actual = "実購入";
const inputs: { date: string; sha256: string }[] = [];
const days = readdirSync(directory).sort().flatMap(file => {
  const date = file.slice(0, -5);
  if (!file.endsWith(".json") || !datePattern.test(date) || date < from || date > through) return [];
  const bytes = readFileSync(join(directory, file));
  const archive = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as Archive;
  if (archive.date !== date || archive.version !== "boatrace-archive-v1" ||
      new Set(archive.records.map(row => row.id)).size !== archive.records.length ||
      new Set(archive.shadowPredictions.map(row => row.raceId)).size !== archive.shadowPredictions.length) {
    throw new Error(`Invalid archive: ${file}`);
  }
  inputs.push({ date, sha256: createHash("sha256").update(bytes).digest("hex") });
  return [archive];
});
if (!days.length) throw new Error("No daily archives matched.");

const funded = new Set<string>();
const agreement = new Set<string>();
const legacy = new Set<string>();
const comparable = researchRaces(days.map(day => {
  const records = new Map(day.records.map(race => [race.id, race]));
  const settled = new Set(day.autoBets.filter(bet => typeof bet.payout === "number").map(bet => bet.race_id));
  const shadowPredictions = day.shadowPredictions.map(row => {
    const predictions = { ...row.predictions } as Record<string, { version: string; tickets: string[] }>;
    const freeze = records.get(row.raceId)?.freeze;
    if (settled.has(row.raceId) && freeze && Date.parse(freeze.frozenAt) < Date.parse(freeze.cutoff) &&
        Date.parse(row.frozenAt) <= Date.parse(freeze.frozenAt)) {
      funded.add(row.raceId);
      predictions[actual] = { version: "adjusted", tickets: freeze.plans.adjusted.tickets.map(ticket => ticket.combination) };
    }
    const selection = selectHydroEnsRace(row);
    if (selection?.selected) agreement.add(row.raceId);
    if (row.selection?.recommended) legacy.add(row.raceId);
    return { ...row, predictions };
  });
  return {
    ...day, shadowPredictions, grades: {}, observations: [],
    records: day.records.map(race => {
      const supplement = supplements[race.id];
      if (!supplement || !race.result || supplement.evidence.url !== race.result.evidence.url) return race;
      return { ...race, result: {
        ...race.result, researchPayouts: { ...race.result.researchPayouts, ...supplement.payouts },
      } };
    }),
  };
})).filter(race => models.every(model => {
  const tickets = race.predictions[model]?.tickets;
  return new Set(tickets).size === 2 && tickets?.length === 2;
}));

function summarize(races: typeof comparable, names: string[]) {
  return compareResearch(races, names, [...kinds], 2, "date").filter(row => row.label === "合計");
}

const purchased = comparable.filter(race => funded.has(race.id));
const paired = { both: 0, hydroEnsOnly: 0, actualOnly: 0, neither: 0, first: 0, second: 0, third: 0 };
for (const race of purchased) {
  const result = race.result;
  if (result?.status !== "official" || result.special) continue;
  const winners = Object.keys(result.payouts);
  if (!winners.length) continue;
  const active = (name: string) => race.predictions[name]!.tickets.filter(ticket =>
    ticket.split("-").every(boat => !result.refundBoats.includes(Number(boat))));
  const baseline = active(actual);
  const candidate = active("HydroEns");
  if (!baseline.length || !candidate.length) continue;
  const actualHit = baseline.some(ticket => winners.includes(ticket));
  const hydroHit = candidate.some(ticket => winners.includes(ticket));
  paired[actualHit ? (hydroHit ? "both" : "actualOnly") : (hydroHit ? "hydroEnsOnly" : "neither")]++;
  if (!actualHit) {
    const prefixMatches = (legs: number) => baseline.some(ticket => winners.some(winner =>
      ticket.split("-").slice(0, legs).join("-") === winner.split("-").slice(0, legs).join("-")));
    paired[prefixMatches(2) ? "third" : prefixMatches(1) ? "second" : "first"]++;
  }
}

console.log(JSON.stringify({
  inputs,
  supplementalPayoutSha256: payoutBytes ? createHash("sha256").update(payoutBytes).digest("hex") : null,
  paired,
  all: summarize(comparable, models),
  purchased: summarize(purchased, [actual, ...models]),
  agreement: summarize(comparable.filter(race => agreement.has(race.id)), models),
  legacy: summarize(comparable.filter(race => legacy.has(race.id)), models),
  other: summarize(comparable.filter(race => !agreement.has(race.id)), models),
}, null, 2));
