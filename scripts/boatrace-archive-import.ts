/**
 * Boat race archive import client (Core migration).
 *
 * The Core backup does not include the boat race collector's own tables.
 * Its durable record is the per-date archives the GitHub sync worker
 * stores in TurfLab-data (boatrace/<date>/archive-<sha256>.json). This
 * CLI replays those archives into a new Core through
 * POST /api/boatrace/archive/import.
 *
 * Archives are append-only snapshots: a date can have several files.
 * Each file is verified against its content-addressed name
 * (sha256 of the canonical JSON), and the most complete snapshot wins —
 * ranked by resulted races, then result revisions, then race count.
 * Only an identical import receipt is treated as skipped; conflicts fail.
 * Use --dry-run to estimate logical rows without calling the Core.
 * Today is deliberately deferred; cut over before the first race of a new day.
 *
 * Usage:
 *   npx tsx scripts/boatrace-archive-import.ts --dir <TurfLab-data clone> \
 *     --data-home <dir with .dev.vars> [--origin https://...] [--remote-core]
 */
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { canonical, obj, type Row } from "../packages/shared/src/domain";

/** Origin policy (mirrors the worker policy): loopback http is always
 *  allowed; a remote Core needs --remote-core and a clean https origin. */
function assertImportOrigin(origin: string, remoteCore: boolean): string {
  const url = new URL(origin);
  const loopback =
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "::1") &&
    /^\d+$/.test(url.port);
  if (loopback) return url.origin;
  if (!remoteCore) throw new Error("LOOPBACK_REQUIRED");
  const clean =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (url.pathname === "" || url.pathname === "/") &&
    !url.search &&
    !url.hash;
  if (!clean) throw new Error("REMOTE_CORE_ORIGIN_INVALID");
  return url.origin;
}

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    "data-home": { type: "string" },
    origin: { type: "string", default: "http://127.0.0.1:8787" },
    "remote-core": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    through: { type: "string" },
  },
});

if (!values.dir) throw new Error("--dir が必要です");
const dataHome =
  values["data-home"] ??
  process.env.TURFLAB_HOME ??
  path.join(process.env.LOCALAPPDATA ?? process.cwd(), "TurfLab");
const coreOrigin = assertImportOrigin(
  values.origin!,
  values["remote-core"] === true || process.env.TURFLAB_REMOTE_CORE === "1",
);
const token = values["dry-run"] ? undefined :
  (await readFile(path.join(dataHome, ".dev.vars"), "utf8")).match(
    /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
  )?.[1];
if (!values["dry-run"] && !token) throw new Error("API_TOKEN_MISSING");
const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
const through = values.through ?? new Date(Date.now() + 9 * 3600000 - 86400000).toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || !Number.isFinite(Date.parse(through)) || through >= today)
  throw new Error("--through は過去の開催日を指定してください");

const boatDir = path.join(values.dir, "boatrace");
const dates = (await readdir(boatDir, { withFileTypes: true }))
  .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
  .map((d) => d.name)
  .sort();

const digestOf = (archive: unknown) => createHash("sha256").update(canonical(archive)).digest("hex");
const arrays = ["records", "autoBets", "research", "shadowPredictions", "officialObservations", "revisions"] as const;
const normalized = (archive: Row) => ({
  version: archive.version, date: archive.date,
  ...Object.fromEntries(arrays.map((key) => [key, archive[key] ?? []])),
});
const selected: { date: string; archive: Row; hash: string; rows: number; pending: number }[] = [];
let deferred = 0;
let imported = 0;
let skipped = 0;
let failed = 0;
for (const date of dates) {
  const files = (await readdir(path.join(boatDir, date)))
    .filter((f) => /^archive-[0-9a-f]{64}\.json$/.test(f));
  if (!files.length) continue;
  if (date > through) {
    deferred++;
    console.log(JSON.stringify({ date, status: "deferred", reason: "after migration boundary" }));
    continue;
  }
  const candidates: { archive: Row; bytes: number }[] = [];
  for (const file of files) {
    const text = await readFile(path.join(boatDir, date, file), "utf8");
    const archive = obj(JSON.parse(text));
    const digest = createHash("sha256").update(canonical(archive)).digest("hex");
    if (`archive-${digest}.json` !== file)
      throw new Error(`アーカイブのハッシュがファイル名と一致しません: ${date}/${file}`);
    if (archive.version !== "boatrace-archive-v1" || archive.date !== date)
      throw new Error("アーカイブ形式または日付が不正です: " + date + "/" + file);
    candidates.push({ archive, bytes: Buffer.byteLength(text) });
  }
  if (!candidates.length) continue;
  const score = (a: Row) => {
    const records = Array.isArray(a.records) ? a.records : [];
    const resulted = records.filter(
      (r) => r && typeof r === "object" && (r as Row).result,
    ).length;
    const revisions = Array.isArray(a.revisions) ? a.revisions.length : 0;
    return [resulted, revisions, records.length] as const;
  };
  candidates.sort((x, y) => {
    const [a1, a2, a3] = score(x.archive);
    const [b1, b2, b3] = score(y.archive);
    return b1 - a1 || b2 - a2 || b3 - a3 || y.bytes - x.bytes;
  });
  const chosen = candidates[0].archive;
  const rows = arrays.reduce((sum, key) => sum + (Array.isArray(chosen[key]) ? chosen[key].length : 0), 1);
  const pending = Array.isArray(chosen.autoBets) ? chosen.autoBets.filter(
    (bet) => bet && typeof bet === "object" && !Array.isArray(bet) && bet.payout == null).length : 0;
  selected.push({ date, archive: chosen, hash: digestOf(chosen), rows, pending });
}
console.log(JSON.stringify({ event: "plan", through, dates: selected.length, deferred,
  logical_rows: selected.reduce((sum, item) => sum + item.rows, 0),
  pending: selected.reduce((sum, item) => sum + item.pending, 0),
  note: "Logical rows include import receipts; SQLite indexes and other writes are not included." }));
if (values["dry-run"]) process.exit(0);
for (const { date, archive: chosen, hash } of selected) {
  const response = await fetch(coreOrigin + "/api/boatrace/archive/import", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(chosen),
    // Never follow redirects with the credential attached.
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  const result = obj(await response.json());
  if (response.ok && result.status === "already_imported" && result.hash === hash) {
    skipped++;
    console.log(JSON.stringify({ date, status: "skipped", hash }));
  } else if (!response.ok || result.status !== "imported" || result.hash !== hash) {
    failed++;
    console.log(JSON.stringify({ date, status: "failed", error: result.error }));
  } else {
    const back = await fetch(coreOrigin + "/api/boatrace/archive?date=" + date, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(120_000),
    });
    const actual = obj(await back.json());
    if (!back.ok || digestOf(normalized(actual)) !== digestOf(normalized(chosen))) {
      failed++;
      console.log(JSON.stringify({ date, status: "failed", error: "ARCHIVE_READBACK_MISMATCH" }));
      break;
    }
    imported++;
    console.log(JSON.stringify({ date, status: "imported", ...result, verified: true }));
  }
}
console.log(JSON.stringify({ event: "summary", imported, skipped, failed, deferred, through }));
if (failed) process.exit(1);
