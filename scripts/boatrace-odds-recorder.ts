/**
 * 競艇: 荒れやすい場の三連複・三連単オッズを、締切前の決まった時点と締切時に記録する。
 * 研究用の記録だけを行い、予想・購入・精算には接続しない。
 *
 * npm run boatrace:odds -- --out <保存先フォルダ> [--venues 02,04,03,14,01] [--once]
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { BoatRace, Evidence } from "../packages/shared/src/boatrace";
import {
  BoatOfficialSource, japanDate, officialUrl, parseOddsStatus, parseProgram, parseTrifectaFull, parseTrioFull, parseVenues,
} from "../workers/api/src/boatrace-official";

export const DEFAULT_VENUES = ["02", "04", "03", "14", "01"]; // 戸田・平和島・江戸川・鳴門・桐生
export const KINDS = ["trio", "trifecta"] as const;
export type Kind = (typeof KINDS)[number];
export type Slot = "t10" | "t5" | "t1" | "final";
const MINUTE = 60_000;
/** 公式サイトは新しい接続の1ページ目に8〜10秒かかることがある */
const SLOW_PAGE = 25_000;
/** 締切からの相対時刻 [開始, 終了)。終了までに取れなければ、その時点は欠測として残す。 */
const WINDOWS: Record<Slot, readonly [number, number]> = {
  t10: [-10 * MINUTE, -5 * MINUTE],
  t5: [-5 * MINUTE, -1.5 * MINUTE],
  t1: [-1.5 * MINUTE, 0],
  final: [5 * MINUTE, 120 * MINUTE],
};
const SLOTS = Object.keys(WINDOWS) as Slot[];

export interface OddsRow {
  schema: "boatrace-odds-v1";
  race_id: string; date: string; venue: string; venue_name: string; race: number;
  kind: Kind; slot: Slot; phase: "prerace" | "final";
  cutoff: string; updated_at: string | null; fetched_at: string; seconds_to_cutoff: number;
  url: string; combos: number; odds: Partial<Record<string, number>>;
}
export interface Task { race: BoatRace; kind: Kind; slot: Slot }

export const taskKey = (raceId: string, kind: Kind, slot: Slot) => `${raceId}|${kind}|${slot}`;

/** いま取得すべきもの。締切が近い順に返すので、混み合っても直前のレースを優先する。 */
export function dueTasks(races: readonly BoatRace[], done: ReadonlySet<string>, now: number): Task[] {
  return races.flatMap((race) => {
    if (!race.cutoff) return [];
    const offset = now - Date.parse(race.cutoff);
    return SLOTS.filter((slot) => offset >= WINDOWS[slot][0] && offset < WINDOWS[slot][1])
      .flatMap((slot) => KINDS.filter((kind) => !done.has(taskKey(race.id, kind, slot))).map((kind) => ({ race, kind, slot })));
  }).sort((a, b) => Number(a.slot === "final") - Number(b.slot === "final") ||
    Date.parse(a.race.cutoff!) - Date.parse(b.race.cutoff!));
}

/** まだ取得の可能性が残る時点があるか。 */
export function hasFuture(races: readonly BoatRace[], done: ReadonlySet<string>, now: number): boolean {
  return races.some((race) => race.cutoff && SLOTS.some((slot) => now < Date.parse(race.cutoff!) + WINDOWS[slot][1] &&
    KINDS.some((kind) => !done.has(taskKey(race.id, kind, slot)))));
}

/** ページを検査して1行にする。締切後の値が「締切前」として混ざらないよう、条件に合わなければ例外にする。 */
export function toRow(task: Task, page: { html: string; evidence: Evidence }): OddsRow {
  const { race, kind, slot } = task;
  const status = parseOddsStatus(page);
  if (!status.cutoff) throw new Error("締切予定時刻を確認できません");
  const fetched = Date.parse(page.evidence.fetchedAt);
  const cutoff = Date.parse(status.cutoff);
  if (slot === "final") {
    if (status.phase !== "closed") throw new Error("締切時オッズが未掲載です");
  } else {
    if (status.phase !== "open" || !status.updatedAt) throw new Error("発売中のオッズではありません");
    if (fetched >= cutoff) throw new Error("締切を過ぎています");
    if (fetched < cutoff + WINDOWS[slot][0] - MINUTE) throw new Error("締切が後ろへ変更されています");
  }
  const odds = kind === "trio" ? parseTrioFull(page) : parseTrifectaFull(page);
  const combos = Object.keys(odds).length;
  if (!combos) throw new Error("オッズを読み取れません");
  return {
    schema: "boatrace-odds-v1", race_id: race.id, date: race.date, venue: race.venue, venue_name: race.venueName, race: race.number,
    kind, slot, phase: slot === "final" ? "final" : "prerace",
    cutoff: status.cutoff, updated_at: status.updatedAt, fetched_at: page.evidence.fetchedAt,
    seconds_to_cutoff: Math.round((cutoff - fetched) / 1000), url: page.evidence.url, combos, odds,
  };
}

/** 保存済みの行。途中で切れた行は読み飛ばす。 */
export function doneKeys(ndjson: string): Set<string> {
  const keys = new Set<string>();
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as OddsRow;
      keys.add(taskKey(row.race_id, row.kind, row.slot));
    } catch { /* 書込み中断で壊れた行 */ }
  }
  return keys;
}

const readText = (file: string) => readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return "";
  throw error;
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: "string" }, venues: { type: "string", default: DEFAULT_VENUES.join(",") }, once: { type: "boolean" },
  } });
  if (!values.out) throw new Error("--out に保存先フォルダを指定してください");
  const wanted = values.venues!.split(",");
  if (wanted.some((venue) => !/^(0[1-9]|1\d|2[0-4])$/.test(venue))) throw new Error("--venues は 01〜24 をカンマ区切りで指定してください");
  const date = japanDate();
  const dir = path.resolve(values.out);
  const file = path.join(dir, `${date}.ndjson`);
  const logFile = path.join(dir, "log.ndjson");
  await mkdir(dir, { recursive: true });
  const log = async (event: string, detail: Record<string, unknown> = {}) => {
    const line = JSON.stringify({ at: new Date().toISOString(), date, event, ...detail });
    console.log(line);
    await appendFile(logFile, line + "\n");
  };
  // その日の記録が終わっていれば、再起動されても公式サイトへアクセスしない
  if ((await readText(logFile)).split("\n").some((line) => line.includes('"event":"day-done"') && line.includes(`"date":"${date}"`))) return;

  const source = new BoatOfficialSource(undefined, 1500);
  const venues = parseVenues(await source.page(officialUrl("index", date), SLOW_PAGE)).filter(({ code }) => wanted.includes(code));
  const races: BoatRace[] = [];
  let programFailed = false;
  for (const { code, name } of venues) {
    try {
      races.push(...parseProgram(await source.page(officialUrl("raceindex", date, code), SLOW_PAGE), name));
    } catch (error) {
      programFailed = true;
      await log("program-failed", { venue: code, error: String(error) });
    }
  }
  const saved = await readText(file);
  if (saved && !saved.endsWith("\n")) await appendFile(file, "\n");
  const done = doneKeys(saved);
  await log("start", { venues: venues.map(({ name }) => name), races: races.length, saved: done.size });

  const retryAt = new Map<string, number>();
  const failures = new Map<string, number>();
  while (hasFuture(races, done, Date.now())) {
    const now = Date.now();
    const task = dueTasks(races, done, now).find((t) => now >= (retryAt.get(taskKey(t.race.id, t.kind, t.slot)) ?? 0));
    if (!task) {
      if (values.once) return;
      await sleep(5000);
      continue;
    }
    const key = taskKey(task.race.id, task.kind, task.slot);
    try {
      const { race } = task;
      const page = await source.page(officialUrl(task.kind === "trio" ? "odds3f" : "odds3t", race.date, race.venue, race.number), SLOW_PAGE);
      race.cutoff = parseOddsStatus(page).cutoff ?? race.cutoff; // 締切の変更に追従する
      const row = toRow(task, page);
      await appendFile(file, JSON.stringify(row) + "\n");
      done.add(key);
    } catch (error) {
      const count = (failures.get(key) ?? 0) + 1;
      failures.set(key, count);
      // 中止レースなどで取れ続けない場合は間隔を空ける
      retryAt.set(key, Date.now() + (task.slot === "final" ? 10 * MINUTE : count < 3 ? 20_000 : MINUTE));
      await log("fetch-failed", { race: task.race.id, kind: task.kind, slot: task.slot, error: String(error) });
    }
  }
  const expected = races.length * KINDS.length * SLOTS.length;
  // 番組を読めなかった場があれば、次の起動で取り直す
  await log(programFailed ? "day-incomplete" : "day-done", { races: races.length, saved: done.size, expected, missing: expected - done.size });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
