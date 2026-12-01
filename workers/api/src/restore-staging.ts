import {
  obj,
  requireCondition,
  str,
  type Row,
} from "../../../packages/shared/src/domain";
import {
  restoreEmpty,
  type Backup,
  type Repository,
} from "../../../packages/shared/src/repository";

/**
 * Staged (chunked) restore.
 *
 * The single-shot POST /api/restore is capped at 16MiB by readBody, which a
 * full production backup can exceed. This module lets a client upload the
 * exact same backup JSON in small string fragments that are staged in
 * Durable Object storage, outside the repository tables, and then committed
 * through the unchanged restoreEmpty() verification path: the assembled
 * backup must pass the same hash, count, reference and empty-target checks,
 * and the post-restore hash comparison, before anything becomes visible.
 *
 * Only one session may be active at a time (single-owner system). A failed
 * commit leaves the staging area untouched so the operator can inspect the
 * session status and abort explicitly.
 */
export interface StagingStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<unknown>;
}

const META_KEY = "restore-staging-meta";
const chunkKey = (index: number) => `restore-staging-chunk:${index}`;
/** Server-side guard per fragment; the client uses 512k characters. */
export const MAX_CHUNK_CHARS = 600_000;
export const MAX_CHUNKS = 1024;

interface StagingMeta {
  version: string;
  counts: Record<string, number>;
  hash: string;
  chunks: number;
  received: number[];
  started_at: string;
}

async function loadMeta(
  storage: StagingStorage,
): Promise<StagingMeta | null> {
  const meta = await storage.get<StagingMeta>(META_KEY);
  return meta && typeof meta === "object" ? meta : null;
}

async function clearStaging(
  storage: StagingStorage,
  meta: StagingMeta | null,
): Promise<void> {
  const keys = [META_KEY];
  if (meta)
    for (let i = 0; i < meta.chunks; i++) keys.push(chunkKey(i));
  // Durable Object storage deletes accept at most 128 keys per call.
  for (let i = 0; i < keys.length; i += 100)
    await storage.delete(keys.slice(i, i + 100));
}

export async function stagedRestoreStatus(storage: StagingStorage) {
  const meta = await loadMeta(storage);
  if (!meta) return null;
  return {
    hash: meta.hash,
    chunks: meta.chunks,
    received: meta.received.length,
    started_at: meta.started_at,
  };
}

export async function beginStagedRestore(
  storage: StagingStorage,
  input: Row,
  now: string,
) {
  const existing = await loadMeta(storage);
  requireCondition(
    !existing,
    "未完了の分割復元セッションがあります。先に破棄してください",
    409,
  );
  const version = str(input, "version");
  requireCondition(version === "0.2", "バックアップ版が不正です");
  const hashValue = str(input, "hash");
  requireCondition(
    /^[0-9a-f]{64}$/.test(hashValue),
    "バックアップのハッシュが不正です",
  );
  const counts = obj(input.counts);
  requireCondition(
    Object.keys(counts).length > 0 &&
      Object.values(counts).every((n) => Number.isInteger(n) && (n as number) >= 0),
    "テーブル件数が不正です",
  );
  const chunks = Number(input.chunks);
  requireCondition(
    Number.isInteger(chunks) && chunks >= 1 && chunks <= MAX_CHUNKS,
    "分割数が不正です",
  );
  const meta: StagingMeta = {
    version,
    counts: counts as Record<string, number>,
    hash: hashValue,
    chunks,
    received: [],
    started_at: now,
  };
  await storage.put({ [META_KEY]: meta });
  return { status: "begun", hash: meta.hash, chunks: meta.chunks };
}

export async function putStagedChunk(storage: StagingStorage, input: Row) {
  const meta = await loadMeta(storage);
  requireCondition(meta, "分割復元セッションがありません", 409);
  const index = Number(input.index);
  requireCondition(
    Number.isInteger(index) && index >= 0 && index < meta!.chunks,
    "分割インデックスが不正です",
  );
  const data = input.data;
  requireCondition(
    typeof data === "string" && data.length <= MAX_CHUNK_CHARS,
    "分割データが不正です",
  );
  await storage.put({ [chunkKey(index)]: data });
  if (!meta!.received.includes(index)) {
    meta!.received = [...meta!.received, index].sort((a, b) => a - b);
    await storage.put({ [META_KEY]: meta });
  }
  return { status: "staged", index, received: meta!.received.length };
}

export async function commitStagedRestore(
  storage: StagingStorage,
  repo: Repository,
) {
  const meta = await loadMeta(storage);
  requireCondition(meta, "分割復元セッションがありません", 409);
  requireCondition(
    meta!.received.length === meta!.chunks,
    `分割データが不足しています (${meta!.received.length}/${meta!.chunks})`,
    409,
  );
  const parts: string[] = [];
  for (let i = 0; i < meta!.chunks; i++) {
    const part = await storage.get<string>(chunkKey(i));
    requireCondition(typeof part === "string", `分割データ${i}がありません`, 409);
    parts.push(part as string);
  }
  let parsed: Backup;
  try {
    parsed = JSON.parse(parts.join("")) as Backup;
  } catch {
    throw new Error("分割データの結合結果がJSONとして不正です");
  }
  requireCondition(
    parsed.version === meta!.version &&
      parsed.hash === meta!.hash &&
      JSON.stringify(parsed.counts) === JSON.stringify(meta!.counts),
    "分割データがセッションの宣言と一致しません",
  );
  // Full verification (hash, counts, references, empty target, post-restore
  // hash) happens inside restoreEmpty, exactly as the single-shot restore.
  await restoreEmpty(repo, parsed);
  await clearStaging(storage, meta);
  return { status: "restored", hash: meta!.hash };
}

export async function abortStagedRestore(storage: StagingStorage) {
  const meta = await loadMeta(storage);
  await clearStaging(storage, meta);
  return { status: "aborted" };
}
