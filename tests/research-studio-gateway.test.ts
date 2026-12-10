import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { JobJournal } from "../scripts/research-studio-job-journal";
import { createResearchGateway, parseIdentities } from "../scripts/research-studio-server";
import { STUDIO_VERSION } from "../packages/shared/src/boatrace-research-studio";

const submission = { requestId: "case1", hypothesis: "Test a frozen model", plan: {
  version: STUDIO_VERSION, modelIds: ["B13"], selections: ["none"], targetRates: [100],
  from: "2026-11-01", to: "2026-11-30" } };
const tokenA = "a".repeat(32), tokenB = "b".repeat(32), tokenAudit = "c".repeat(32);
describe("Research Studio job journal", () => {
  it("deduplicates requests, separates actors and persists cancellation", () => {
    const root = mkdtempSync(join(tmpdir(), "studio-"));
    try {
      const j = new JobJournal(root);
      const a = j.submit("claude", submission);
      expect(j.submit("claude", submission)).toEqual(a);
      expect(() => j.submit("claude", { ...submission, hypothesis: "changed" })).toThrow();
      const b = j.submit("muse", submission);
      expect(b.id).not.toBe(a.id);
      expect(j.get(a.id, "muse")).toBeUndefined();
      expect(j.get(a.id, "auditor", true)).toEqual(a);
      expect(() => j.cancel(a.id, "muse")).toThrow();
      j.cancel(a.id, "claude");
      expect(new JobJournal(root).get(a.id, "claude")?.state).toBe("cancelled");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("marks interrupted running jobs failed instead of reexecuting them", () => {
    const root = mkdtempSync(join(tmpdir(), "studio-"));
    try {
      const j = new JobJournal(root);
      const a = j.submit("claude", submission);
      j.change(a.id, "running");
      expect(() => j.cancel(a.id, "claude")).toThrow();
      expect(new JobJournal(root).get(a.id, "claude")?.state).toBe("failed");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("enforces per-actor queue limit and rejects paths/unknown fields", () => {
    const root = mkdtempSync(join(tmpdir(), "studio-"));
    try {
      const j = new JobJournal(root);
      expect(() => j.submit("claude", { ...submission, path: "/secret" })).toThrow();
      for (let i = 0; i < 4; i++) j.submit("claude", { ...submission, requestId: "r" + i });
      expect(() => j.submit("claude", { ...submission, requestId: "r4" })).toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
describe("Research Studio gateway", () => {
  it("authorizes scoped clients and returns completed aggregate results", async () => {
    const root = mkdtempSync(join(tmpdir(), "studio-http-"));
    const journal = new JobJournal(root);
    let calls = 0;
    const g = createResearchGateway({ journal, identities: parseIdentities([
      { actor: "claude", token: tokenA }, { actor: "muse", token: tokenB }, { actor: "audit", token: tokenAudit, audit: true },
    ]), catalog: {}, run: async () => { calls++; }, result: () => ({ aggregate: true }) });
    try {
      await new Promise<void>((resolve) => g.server.listen(0, "127.0.0.1", resolve));
      const base = "http://127.0.0.1:" + (g.server.address() as AddressInfo).port + "/research/v1";
      const call = (path: string, token?: string, body?: unknown) => fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      expect((await call("/jobs")).status).toBe(401);
      expect((await call("/jobs", tokenAudit, submission)).status).toBe(403);
      const submitted = await call("/jobs", tokenA, submission);
      expect(submitted.status).toBe(202);
      const job = await submitted.json() as { id: string };
      expect((await call("/jobs/" + job.id, tokenB)).status).toBe(404);
      expect((await call("/jobs/" + job.id, tokenAudit)).status).toBe(200);
      expect((await call("/jobs/" + job.id + "/result", tokenA)).status).toBe(200);
      expect(await (await call("/jobs/" + job.id + "/result", tokenA)).json()).toEqual({ aggregate: true });
      expect((await call("/jobs", tokenA, submission)).status).toBe(202);
      expect(calls).toBe(1);
    } finally {
      await new Promise<void>((resolve) => g.server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
