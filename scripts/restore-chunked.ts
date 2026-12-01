/**
 * Chunked (staged) restore client.
 *
 * The single-shot POST /api/restore accepts at most 16MiB, which a full
 * production backup can exceed. This CLI uploads the same backup JSON to
 * the Core's staged-restore endpoints in 512k-character fragments and then
 * commits; the Core verifies the assembled backup with the exact same
 * checks as the single-shot restore (hash, counts, references, empty
 * target, post-restore hash) before anything becomes visible.
 *
 * Usage:
 *   npx tsx scripts/restore-chunked.ts --file backup.json \
 *     --data-home <dir with .dev.vars> [--origin https://...] [--remote-core]
 *   ... --abort   Discard an unfinished staged session instead.
 */
import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { obj, type Row } from "../packages/shared/src/domain";

/**
 * Origin policy (mirrors the worker policy): loopback http origins are
 * always allowed; a remote Core requires the explicit --remote-core flag
 * and a credential-free https origin.
 */
function assertRestoreOrigin(origin: string, remoteCore: boolean): string {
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

const CHUNK_CHARS = 512_000;
const MAX_RESTORE_BYTES = 24 * 1024 * 1024;

const { values } = parseArgs({
  options: {
    file: { type: "string" },
    "data-home": { type: "string" },
    origin: { type: "string", default: "http://127.0.0.1:8787" },
    "remote-core": { type: "boolean", default: false },
    abort: { type: "boolean", default: false },
  },
});

const dataHome =
  values["data-home"] ??
  process.env.TURFLAB_HOME ??
  path.join(process.env.LOCALAPPDATA ?? process.cwd(), "TurfLab");
const coreOrigin = assertRestoreOrigin(
  values.origin!,
  values["remote-core"] === true ||
    process.env.TURFLAB_REMOTE_CORE === "1",
);
const vars = await readFile(path.join(dataHome, ".dev.vars"), "utf8");
const token = vars.match(
  /^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m,
)?.[1];
if (!token) throw new Error("API_TOKEN_MISSING");

const api = async (route: string, body?: unknown): Promise<Row> => {
  const response = await fetch(coreOrigin + "/api" + route, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    // Never follow redirects with the credential attached.
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  const result = obj(await response.json());
  if (!response.ok)
    throw new Error(
      `CORE_${response.status}: ${String(result.error ?? "unknown").replaceAll(token, "[認証情報]")}`,
    );
  return result;
};

if (values.abort) {
  console.log(JSON.stringify(await api("/restore/staged/abort", {})));
  process.exit(0);
}

if (!values.file) throw new Error("--file が必要です");
const text = await readFile(values.file, "utf8");
if (Buffer.byteLength(text) > MAX_RESTORE_BYTES)
  throw new Error("分割復元は合計24MiB以内です。より大きいバックアップは別方式が必要です");
const backup = obj(JSON.parse(text));
const chunks = Math.max(1, Math.ceil(text.length / CHUNK_CHARS));
console.log(
  JSON.stringify({
    event: "restore.begin",
    bytes: Buffer.byteLength(text),
    chunks,
    hash: backup.hash,
  }),
);
await api("/restore/staged/begin", {
  version: backup.version,
  counts: backup.counts,
  hash: backup.hash,
  chunks,
});
for (let i = 0; i < chunks; i++) {
  await api("/restore/staged/chunk", {
    index: i,
    data: text.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS),
  });
  console.log(JSON.stringify({ event: "restore.chunk", index: i, chunks }));
}
const committed = await api("/restore/staged/commit", {});
const after = await api("/backup");
console.log(
  JSON.stringify({
    event: "restore.committed",
    status: committed.status,
    hash: after.hash,
    verified: after.hash === backup.hash,
  }),
);
if (after.hash !== backup.hash) throw new Error("RESTORE_HASH_MISMATCH");
