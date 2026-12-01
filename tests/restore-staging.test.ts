import { describe, expect, it } from "vitest";
import { type Row } from "../packages/shared/src/domain";
import {
  backup,
  MemoryRepository,
  type Backup,
} from "../packages/shared/src/repository";
import {
  abortStagedRestore,
  beginStagedRestore,
  commitStagedRestore,
  putStagedChunk,
  stagedRestoreStatus,
  MAX_RESTORE_BYTES,
  type StagingStorage,
} from "../workers/api/src/restore-staging";

const NOW = "2026-12-01T00:00:00.000Z";

/** In-memory stand-in for Durable Object storage (only the used surface). */
class FakeStorage implements StagingStorage {
  private map = new Map<string, unknown>();
  async transaction<T>(repo: MemoryRepository, run: () => Promise<T>): Promise<T> {
    const storageBefore = structuredClone(this.map);
    const rowsBefore = structuredClone(repo.data);
    try {
      return await run();
    } catch (error) {
      this.map = storageBefore;
      repo.data = rowsBefore;
      throw error;
    }
  }
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put(entries: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(entries)) this.map.set(k, v);
  }
  async delete(keys: string[]): Promise<unknown> {
    let n = 0;
    for (const k of keys) if (this.map.delete(k)) n++;
    return n;
  }
}

async function sampleBackup(): Promise<Backup> {
  const repo = new MemoryRepository();
  await repo.put("tracks", {
    schema_version: "0.2",
    track_id: "mizusawa",
    name: "水沢",
    jurisdiction: "岩手",
    location: "岩手県奥州市",
    timezone: "Asia/Tokyo",
  } as Row);
  await repo.put("horses", {
    schema_version: "0.2",
    horse_id: "h1",
    horse_name: "テスト馬",
    sex: "牡",
    birth_date: "2021-04-01",
    pedigree_json: {},
    trainer_external_id: "trainer-1",
  } as Row);
  return backup(repo);
}

/** Split a backup into `parts` string fragments, like the CLI client. */
function fragments(b: Backup, parts: number): string[] {
  const text = JSON.stringify(b);
  const size = Math.ceil(text.length / parts);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

async function stageAll(storage: FakeStorage, b: Backup, parts = 3) {
  const frags = fragments(b, parts);
  await beginStagedRestore(
    storage,
    { version: b.version, counts: b.counts, hash: b.hash, chunks: frags.length } as Row,
    NOW,
  );
  for (let i = 0; i < frags.length; i++)
    await putStagedChunk(storage, { index: i, data: frags[i] } as unknown as Row);
  return frags;
}

function commit(storage: FakeStorage, target: MemoryRepository) {
  return commitStagedRestore(storage, target, (run) => storage.transaction(target, run));
}

describe("staged (chunked) restore", () => {
  it("restores a multi-chunk backup through the verified restore path", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await stageAll(storage, b);
    expect(await stagedRestoreStatus(storage)).toMatchObject({
      hash: b.hash,
      chunks: 3,
      received: 3,
    });
    const target = new MemoryRepository();
    await expect(commit(storage, target)).resolves.toMatchObject({
      status: "restored",
      hash: b.hash,
    });
    expect((await backup(target)).hash).toBe(b.hash);
    // Staging is cleared after a successful commit.
    expect(await stagedRestoreStatus(storage)).toBeNull();
  });

  it("refuses to commit while chunks are missing and keeps the session", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    const frags = fragments(b, 3);
    await beginStagedRestore(
      storage,
      { version: b.version, counts: b.counts, hash: b.hash, chunks: 3 } as Row,
      NOW,
    );
    await putStagedChunk(storage, { index: 0, data: frags[0] } as unknown as Row);
    const target = new MemoryRepository();
    await expect(commit(storage, target)).rejects.toThrow("不足");
    expect(await stagedRestoreStatus(storage)).not.toBeNull();
    expect(await target.list("tracks")).toHaveLength(0);
  });

  it("rejects a second session and supports abort", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await stageAll(storage, b, 2);
    await expect(
      beginStagedRestore(
        storage,
        { version: b.version, counts: b.counts, hash: b.hash, chunks: 1 } as Row,
        NOW,
      ),
    ).rejects.toThrow("未完了");
    await expect(abortStagedRestore(storage)).resolves.toMatchObject({
      status: "aborted",
    });
    expect(await stagedRestoreStatus(storage)).toBeNull();
  });

  it("detects tampered fragments via the session declaration and hash", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    const frags = fragments(b, 3);
    await beginStagedRestore(
      storage,
      { version: b.version, counts: b.counts, hash: b.hash, chunks: 3 } as Row,
      NOW,
    );
    // Corrupt the middle fragment so the assembled JSON no longer matches.
    const tampered = frags[1].replace(/[0-9]/, "x");
    await putStagedChunk(storage, { index: 0, data: frags[0] } as unknown as Row);
    await putStagedChunk(storage, { index: 1, data: tampered } as unknown as Row);
    await putStagedChunk(storage, { index: 2, data: frags[2] } as unknown as Row);
    const target = new MemoryRepository();
    await expect(commit(storage, target)).rejects.toThrow();
    expect(await target.list("tracks")).toHaveLength(0);
    // The session survives a failed commit so the operator can abort.
    expect(await stagedRestoreStatus(storage)).not.toBeNull();
  });

  it("rolls back partial writes and preserves all fragments for retry", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await stageAll(storage, b);
    const target = new MemoryRepository();
    const original = target.put.bind(target);
    let calls = 0;
    target.put = async (table, row) => {
      await original(table, row);
      if (++calls === 2) throw new Error("simulated interruption");
    };
    await expect(commit(storage, target)).rejects.toThrow("simulated interruption");
    expect(await target.list("tracks")).toHaveLength(0);
    expect(await target.list("horses")).toHaveLength(0);
    expect(await stagedRestoreStatus(storage)).toMatchObject({ received: 3 });
    target.put = original;
    await expect(commit(storage, target)).resolves.toMatchObject({ status: "restored" });
    expect((await backup(target)).hash).toBe(b.hash);
  });

  it("rolls back on post-write hash mismatch", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await stageAll(storage, b);
    const target = new MemoryRepository();
    const original = target.put.bind(target);
    target.put = async (table, row) => {
      await original(table, table === "tracks" ? { ...row, name: "別名" } : row);
    };
    await expect(commit(storage, target)).rejects.toThrow("復元後のハッシュ不一致");
    expect(await target.list("tracks")).toHaveLength(0);
    expect(await target.list("horses")).toHaveLength(0);
    expect(await stagedRestoreStatus(storage)).toMatchObject({ received: 3 });
  });

  it("rolls back business writes and staging cleanup if deletion fails", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await stageAll(storage, b);
    const target = new MemoryRepository();
    const original = storage.delete.bind(storage);
    storage.delete = async (keys) => {
      await original(keys);
      throw new Error("cleanup interrupted");
    };
    await expect(commit(storage, target)).rejects.toThrow("cleanup interrupted");
    expect(await target.list("tracks")).toHaveLength(0);
    expect(await stagedRestoreStatus(storage)).toMatchObject({ received: 3 });
    storage.delete = original;
    await expect(commit(storage, target)).resolves.toMatchObject({ hash: b.hash });
  });

  it("bounds aggregate UTF-8 bytes and does not double-count a retried chunk", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await beginStagedRestore(storage, {
      version: b.version, counts: b.counts, hash: b.hash, chunks: 20,
    } as Row, NOW);
    const data = "馬".repeat(500_000);
    const count = Math.floor(MAX_RESTORE_BYTES / 1_500_000);
    for (let i = 0; i < count; i++)
      await putStagedChunk(storage, { index: i, data } as Row);
    await putStagedChunk(storage, { index: 0, data } as Row);
    await expect(putStagedChunk(storage, { index: count, data } as Row)).rejects.toThrow("24MiB");
    expect(await stagedRestoreStatus(storage)).toMatchObject({
      received: count, bytes: count * 1_500_000,
    });
  });

  it("refuses to restore into a non-empty target, like the single-shot path", async () => {
    const b = await sampleBackup();
    const storage = new FakeStorage();
    await stageAll(storage, b, 2);
    const target = new MemoryRepository();
    await target.put("tracks", {
      schema_version: "0.2",
      track_id: "other",
      name: "他場",
      jurisdiction: "他",
      location: "他県",
      timezone: "Asia/Tokyo",
    } as Row);
    await expect(commit(storage, target)).rejects.toThrow("空");
  });
});
