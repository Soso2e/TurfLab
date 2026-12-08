// 競艇勝敗決定構造リバースエンジニアリング・並行検証CLI（研究専用・本番非干渉）。
// 使い方: npm run boatrace:causal-research -- <TurfLab-dataパス> [--mode rich|base|both] [--out file.md]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BOATS, type BoatRecord, type Grade } from "../packages/shared/src/boatrace";
import { mergeBoatArchives } from "../packages/shared/src/boatrace-research";
import {
  convertBackfillToBoatRecord,
  mergeBackfillAndArchives,
  type RawBackfillRace,
} from "../packages/shared/src/boatrace-model-benchmark";
import {
  formatCausalBenchmarkMarkdown,
  parseSignedSt,
  runCausalExpandingBenchmark,
  type RichBoatEntry,
  type RichBoatExhibition,
  type RichBoatOutcome,
  type RichBoatRace,
} from "../packages/shared/src/causal-research";
import { loadArchiveInputs } from "./boatrace-research-cli";

interface RawFullBackfillEntry {
  boat: number;
  racerId?: string | null;
  name?: string;
  grade?: string | null;
  flyingCount?: number | null;
  lateCount?: number | null;
  avgSt?: number | null;
  nationalWinRate?: number | null;
  national2Rate?: number | null;
  national3Rate?: number | null;
  localWinRate?: number | null;
  local2Rate?: number | null;
  local3Rate?: number | null;
  motor2Rate?: number | null;
  motor3Rate?: number | null;
  boat2Rate?: number | null;
  boat3Rate?: number | null;
}

interface RawFullBackfillRace extends RawBackfillRace {
  racelist?: RawFullBackfillEntry[];
  beforeinfo?: {
    entries?: { boat: number; course: number | null; st: string | null; flying: boolean | null }[];
    times?: Record<string, number>;
    tilts?: Record<string, number>;
    weights?: Record<string, number>;
  };
}

const VALID_GRADES = new Set<string>(["B2", "B1", "A2", "A1"]);
function toGrade(g: string | null | undefined): Grade | null {
  return g && VALID_GRADES.has(g) ? (g as Grade) : null;
}

function extractOutcome(rec: BoatRecord): RichBoatOutcome | null {
  const res = rec.result;
  if (!res || res.status !== "official" || (res.refundBoats && res.refundBoats.length > 0)) return null;
  const posMap = new Map<number, number>();
  for (const f of res.finishes ?? []) {
    const p = Number(f.position);
    const b = Number(f.boat);
    if (p >= 1 && p <= 6 && b >= 1 && b <= 6) posMap.set(p, b);
  }
  const b1 = posMap.get(1);
  const b2 = posMap.get(2);
  const b3 = posMap.get(3);
  if (!b1 || !b2 || !b3 || new Set([b1, b2, b3]).size < 3) return null;
  const payout = res.payouts?.[`${b1}-${b2}-${b3}`];
  if (typeof payout !== "number" || !Number.isFinite(payout) || payout <= 0) return null;

  const actualCourses: (number | null)[] = [null, null, null, null, null, null];
  const actualSts: (number | null)[] = [null, null, null, null, null, null];
  for (const c of res.courses ?? []) {
    if (c.boat >= 1 && c.boat <= 6) {
      actualCourses[c.boat - 1] = c.course ?? c.boat;
      actualSts[c.boat - 1] = parseSignedSt(c.st, c.flying).signed;
    }
  }
  return { order: [b1, b2, b3], payout, actualCourses, actualSts };
}

function extractExhibitionFromBase(
  rec: BoatRecord,
  rawWeights?: Record<string, number>,
): RichBoatExhibition | null {
  const cutoffMs = rec.cutoff ? Date.parse(rec.cutoff) : NaN;
  const ex = rec.exhibition;
  const fr = rec.freeze;

  // 締切前展示のみを厳格に使用（データリーク防止）
  const useFreeze = Boolean(fr && fr.entries.length === 6);
  const useEx = Boolean(
    ex &&
      ex.entries.length === 6 &&
      ex.times &&
      (!ex.evidence?.fetchedAt ||
        !Number.isFinite(cutoffMs) ||
        Date.parse(ex.evidence.fetchedAt) < cutoffMs),
  );

  if (!useFreeze && !useEx) return null;

  const courses = [1, 2, 3, 4, 5, 6];
  const sts: (number | null)[] = [null, null, null, null, null, null];
  const isF = [false, false, false, false, false, false];
  const fDepth = [0, 0, 0, 0, 0, 0];
  const times = [0, 0, 0, 0, 0, 0];
  const tilts = [-0.5, -0.5, -0.5, -0.5, -0.5, -0.5];
  const weights: (number | null)[] = [null, null, null, null, null, null];

  if (useEx && ex) {
    for (const e of ex.entries) {
      const i = e.boat - 1;
      if (i < 0 || i >= 6) continue;
      courses[i] = e.course;
      const parsed = parseSignedSt(e.st, e.flying);
      sts[i] = parsed.signed;
      isF[i] = parsed.isF;
      fDepth[i] = parsed.depth;
    }
    for (let b = 1; b <= 6; b++) {
      const t = ex.times?.[b];
      if (typeof t !== "number" || !Number.isFinite(t)) return null;
      times[b - 1] = t;
      const tl = ex.tilts?.[b];
      if (typeof tl === "number" && Number.isFinite(tl)) tilts[b - 1] = tl;
      const wt = rawWeights?.[String(b)];
      if (typeof wt === "number" && Number.isFinite(wt)) weights[b - 1] = wt;
    }
    return { courses, sts, isF, fDepth, times, tilts, weights };
  }

  if (useFreeze && fr) {
    for (const e of fr.entries) {
      const i = e.boat - 1;
      if (i < 0 || i >= 6) continue;
      if (e.exhibitionCourse === null || e.exhibitionSeconds === null) return null;
      courses[i] = e.exhibitionCourse;
      const parsed = parseSignedSt(e.exhibitionST, e.exhibitionF);
      sts[i] = parsed.signed;
      isF[i] = parsed.isF;
      fDepth[i] = parsed.depth;
      times[i] = e.exhibitionSeconds;
      if (typeof e.exhibitionTilt === "number" && Number.isFinite(e.exhibitionTilt)) {
        tilts[i] = e.exhibitionTilt;
      }
      const wt = rawWeights?.[String(e.boat)];
      if (typeof wt === "number" && Number.isFinite(wt)) weights[i] = wt;
    }
    return { courses, sts, isF, fDepth, times, tilts, weights };
  }

  return null;
}

export function loadRichAndBaseBoatRaces(dataRoot: string): RichBoatRace[] {
  const backfillDir = join(dataRoot, "boatrace-research", "backfill");
  const rawBackfillMap = new Map<string, RawFullBackfillRace>();
  const backfillRecords: BoatRecord[] = [];

  if (existsSync(backfillDir)) {
    for (const file of readdirSync(backfillDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      const parsed = JSON.parse(readFileSync(join(backfillDir, file), "utf8")) as {
        races?: RawFullBackfillRace[];
      };
      for (const r of parsed.races ?? []) {
        rawBackfillMap.set(r.id, r);
        backfillRecords.push(convertBackfillToBoatRecord(r));
      }
    }
  }

  const obsRacelistMap = new Map<string, RawFullBackfillEntry[]>();
  const obsWeightsMap = new Map<string, Record<string, number>>();
  let archiveRecords: BoatRecord[] = [];
  const boatraceDir = join(dataRoot, "boatrace");
  if (existsSync(boatraceDir)) {
    const { archives, missingDays } = loadArchiveInputs(dataRoot);
    archiveRecords = mergeBoatArchives(archives, missingDays).races;
    for (const arch of archives) {
      for (const rawObs of arch.officialObservations ?? []) {
        if (!rawObs || typeof rawObs !== "object") continue;
        const obs = rawObs as {
          raceId?: string;
          kind?: string;
          phase?: string;
          complete?: boolean;
          entries?: RawFullBackfillEntry[];
          weights?: Record<string, number>;
        };
        if (!obs.raceId || obs.phase !== "pre-cutoff") continue;
        if (obs.kind === "racelist" && obs.complete && Array.isArray(obs.entries) && !obsRacelistMap.has(obs.raceId)) {
          obsRacelistMap.set(obs.raceId, obs.entries);
        }
        if (obs.kind === "beforeinfo" && obs.weights && !obsWeightsMap.has(obs.raceId)) {
          obsWeightsMap.set(obs.raceId, obs.weights);
        }
      }
    }
  }

  const merged = mergeBackfillAndArchives(backfillRecords, archiveRecords);

  return merged.races.map((rec): RichBoatRace => {
    const rawBf = rawBackfillMap.get(rec.id);
    const obsRacelist = obsRacelistMap.get(rec.id);
    const entries: RichBoatEntry[] = BOATS.map((b) => {
      const baseE = rec.entries.find((e) => e.boat === b);
      const bfE = rawBf?.racelist?.find((e) => e.boat === b) ?? obsRacelist?.find((e) => e.boat === b);
      return {
        boat: b,
        racerId: bfE?.racerId ?? null,
        name: bfE?.name || baseE?.name || "",
        grade: toGrade(bfE?.grade) ?? baseE?.grade_original ?? null,
        flyingCount: bfE?.flyingCount ?? null,
        lateCount: bfE?.lateCount ?? null,
        avgSt: bfE?.avgSt ?? null,
        nationalWinRate: bfE?.nationalWinRate ?? null,
        national2Rate: bfE?.national2Rate ?? null,
        national3Rate: bfE?.national3Rate ?? null,
        localWinRate: bfE?.localWinRate ?? null,
        local2Rate: bfE?.local2Rate ?? null,
        local3Rate: bfE?.local3Rate ?? null,
        motor2Rate: bfE?.motor2Rate ?? null,
        motor3Rate: bfE?.motor3Rate ?? null,
        boat2Rate: bfE?.boat2Rate ?? null,
        boat3Rate: bfE?.boat3Rate ?? null,
      };
    });

    const hasRichRacelist = entries.every(
      (e) => e.nationalWinRate !== null && e.avgSt !== null && e.motor2Rate !== null,
    );

    return {
      id: rec.id,
      date: rec.date,
      venue: rec.venue,
      venueName: rec.venueName,
      number: rec.number,
      cutoff: rec.cutoff,
      hasRichRacelist,
      entries,
      exhibition: extractExhibitionFromBase(
        rec,
        rawBf?.beforeinfo?.weights ??
          (rec.exhibition?.weights as Record<string, number> | undefined) ??
          obsWeightsMap.get(rec.id),
      ),
      baseRecord: rec,
      outcome: extractOutcome(rec),
    };
  });
}

if (
  import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` ||
  process.argv[1]?.endsWith("boatrace-causal-research.ts")
) {
  const args = process.argv.slice(2);
  const modeIdx = args.indexOf("--mode");
  const modeArg = (modeIdx >= 0 ? args[modeIdx + 1] : "both") as "rich" | "base" | "both";
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const dataRoot = resolve(
    args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "../TurfLab-data",
  );

  const races = loadRichAndBaseBoatRaces(dataRoot);
  const richCount = races.filter((r) => r.hasRichRacelist && r.outcome && r.exhibition).length;
  const baseCount = races.filter((r) => r.outcome && r.exhibition).length;
  console.log(`Loaded total=${races.length} (valid base=${baseCount}, valid rich=${richCount})`);

  const outputs: string[] = [];

  if (modeArg === "rich" || modeArg === "both") {
    const t0 = Date.now();
    const repRich = runCausalExpandingBenchmark(races, {
      mode: "rich",
      warmupDays: 7,
      splits: [
        { label: "Discovery (開発期間)", from: "2026-10-27", to: "2026-11-12" },
        { label: "Validation (未使用検証期間)", from: "2026-11-13", to: "2026-11-27" },
      ],
    });
    const md = `## Rich Data Benchmark (Full Racelist + Exhibition, ${((Date.now() - t0) / 1000).toFixed(1)}s)\n\n${formatCausalBenchmarkMarkdown(repRich)}`;
    console.log("\n" + md);
    outputs.push(md);
  }

  if (modeArg === "base" || modeArg === "both") {
    const t0 = Date.now();
    const repBase = runCausalExpandingBenchmark(races, {
      mode: "base",
      warmupDays: 7,
      splits: [
        { label: "Discovery (10/27〜11/12)", from: "2026-10-27", to: "2026-11-12" },
        { label: "Validation (11/13〜11/27)", from: "2026-11-13", to: "2026-11-27" },
        { label: "完全未使用アーカイブ (11/28〜12/07)", from: "2026-11-28", to: "2026-12-07" },
      ],
    });
    const md = `## Full-Period Base Data Benchmark (Grade + Exhibition + Online Racer Profile, ${((Date.now() - t0) / 1000).toFixed(1)}s)\n\n${formatCausalBenchmarkMarkdown(repBase)}`;
    console.log("\n" + md);
    outputs.push(md);
  }

  if (outPath) {
    writeFileSync(resolve(outPath), outputs.join("\n---\n\n"), "utf8");
    console.log(`Saved markdown report to ${resolve(outPath)}`);
  }
}
