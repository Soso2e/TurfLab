import { describe, expect, it } from "vitest";
import { createCoreApi, withHeartbeat } from "../scripts/core-api";

const setup = (answers: (Error | number)[]) => {
  const calls: string[] = [], waits: number[] = [];
  const api = createCoreApi({
    origin: "http://core.test", token: "test-token",
    fetchImpl: (async (url: string) => {
      calls.push(url);
      const next = answers.shift() ?? 200;
      if (next instanceof Error) throw next;
      return new Response(next >= 500 ? "Network connection lost." : JSON.stringify(next === 200 ? { ok: true } : { error: "x" }), { status: next });
    }) as unknown as typeof fetch,
    wait: async (ms) => { waits.push(ms); },
  });
  return { api, calls, waits };
};
const lost = () => new TypeError("fetch failed");

describe("Coreへの通信", () => {
  it("回答の保存中に接続が切れても、送り直して残す", async () => {
    const t = setup([lost(), 500]);
    await expect(t.api("/race-desk/jobs/a/complete", { reply: "x" })).resolves.toEqual({ ok: true });
    expect(t.calls).toHaveLength(3);
    expect(t.waits).toEqual([500, 2000]);
  });
  it("切れ続けるときは、回数を決めてあきらめる", async () => {
    const t = setup([lost(), lost(), lost(), lost(), lost()]);
    await expect(t.api("/race-desk/facts?race_id=1")).rejects.toThrow("fetch failed");
    expect(t.calls).toHaveLength(4);
  });
  it("ジョブの受け取り、時間切れ、Coreが断った依頼はやり直さない", async () => {
    const claim = setup([lost()]);
    await expect(claim.api("/race-desk/jobs/claim", {})).rejects.toThrow("fetch failed");
    const slow = setup([new DOMException("timeout", "TimeoutError")]);
    await expect(slow.api("/race-desk/jobs/a/complete", {})).rejects.toThrow("timeout");
    const refused = setup([409]);
    await expect(refused.api("/race-desk/jobs/a/complete", {})).rejects.toThrow("CORE_HTTP_409");
    expect([claim, slow, refused].map((t) => t.calls.length)).toEqual([1, 1, 1]);
  });
  it("処理中だけ生存通知を送り、通知の失敗で処理を止めない", async () => {
    let beats = 0;
    const beat = async () => { beats += 1; throw lost(); };
    await expect(withHeartbeat(beat, () => new Promise((r) => { setTimeout(() => r("done"), 60); }), 10)).resolves.toBe("done");
    const seen = beats;
    expect(seen).toBeGreaterThan(0);
    await new Promise((r) => { setTimeout(r, 40); });
    expect(beats).toBe(seen);
  });
});
