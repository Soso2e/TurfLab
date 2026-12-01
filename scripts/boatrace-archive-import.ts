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
 * Dates the Core already holds are reported as skipped (HTTP 409), so
 * re-running the whole import is safe.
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
const vars = await readFile(path.join(dataHome, ".dev.vars"), "utf8");
const token = vars.match(
  /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
)?.[1];
if (!token) throw new Error("API_TOKEN_MISSING");

const boatDir = path.join(values.dir, "boatrace");
const dates = (await readdir(boatDir, { withFileTypes: true }))
  .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
  .map((d) => d.name)
  .sort();

let imported = 0;
let skipped = 0;
let failed = 0;
for (const date of dates) {
  const files = (await readdir(path.join(boatDir, date)))
    .filter((f) => /^archive-[0-9a-f]{64}\.json$/.test(f));
  const candidates: { archive: Row; bytes: number }[] = [];
  for (const file of files) {
    const text = await readFile(path.join(boatDir, date, file), "utf8");
    const archive = obj(JSON.parse(text));
    const digest = createHash("sha256").update(canonical(archive)).digest("hex");
    if (`archive-${digest}.json` !== file)
      throw new Error(`アーカイブのハッシュがファイル名と一致しません: ${date}/${file}`);
    if (archive.version === "boatrace-archive-v1" && archive.date === date)
      candidates.push({ archive, bytes: text.length });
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
  if (response.status === 409) {
    skipped++;
    console.log(JSON.stringify({ date, status: "skipped", error: result.error }));
  } else if (!response.ok) {
    failed++;
    console.log(JSON.stringify({ date, status: "failed", error: result.error }));
  } else {
    imported++;
    console.log(JSON.stringify({ date, status: "imported", ...result }));
  }
}
console.log(JSON.stringify({ event: "summary", imported, skipped, failed }));
if (failed) process.exit(1);
