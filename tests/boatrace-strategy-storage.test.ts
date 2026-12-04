import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readResearchRows, readStrategyPackets, writeResearchRows } from "../scripts/boatrace-strategy-research";

describe("research evidence storage", () => {
  it("streams Unicode records without a monolithic JSON string and refuses overwrite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-strategy-storage-"));
    try {
      const path = join(dir, "rows.jsonl"), rows = Array.from({ length: 300 }, (_, i) => ({ i, reason: "検証".repeat(2500) }));
      const digest = writeResearchRows(path, rows);
      expect(await readResearchRows(path)).toEqual(rows);
      expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(digest);
      expect(() => writeResearchRows(path, rows)).toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("rejects changed input snapshots, duplicate forecasts and late or pre-lock captures", () => {
    const dir = mkdtempSync(join(tmpdir(), "boat-strategy-packets-"));
    try {
      mkdirSync(join(dir, "forward")); mkdirSync(join(dir, "inputs"));
      const raw = JSON.stringify({ id: "race" }) + "\n";
      const inputHash = createHash("sha256").update(raw).digest("hex");
      writeFileSync(join(dir, "inputs", `race-${inputHash}.json`), raw);
      const packet = { protocolHash: "p", inputHash, decisions: [], forecasts: [{ raceId: "race", modelId: "test",
        at: "2026-12-05T11:59:00+09:00", cutoff: "2026-12-05T12:00:00+09:00" }] };
      const file = join(dir, "forward", "one.json"), lock = "2026-12-04T21:00:00+09:00";
      writeFileSync(file, JSON.stringify(packet));
      expect(readStrategyPackets(dir, "p", lock)).toHaveLength(1);
      expect(() => readStrategyPackets(dir, "p", "2026-12-06T00:00:00+09:00")).toThrow("period");
      writeFileSync(join(dir, "forward", "two.json"), JSON.stringify(packet));
      expect(() => readStrategyPackets(dir, "p", lock)).toThrow("Duplicate");
      rmSync(join(dir, "forward", "two.json"));
      packet.forecasts[0].at = packet.forecasts[0].cutoff;
      writeFileSync(file, JSON.stringify(packet));
      expect(() => readStrategyPackets(dir, "p", lock)).toThrow("period");
      writeFileSync(join(dir, "inputs", `race-${inputHash}.json`), "changed");
      expect(() => readStrategyPackets(dir, "p", lock)).toThrow("hash mismatch");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
