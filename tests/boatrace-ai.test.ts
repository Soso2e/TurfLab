import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoatCollector } from "../workers/api/src/boatrace-collector";
import { buildBoatRacePredictionPrompt } from "../workers/api/src/boatrace-ai";
import { buildHydrogenArgs, parseHydrogenStream } from "../scripts/boatrace-ai-runner";

function createTestState() {
  const database = new DatabaseSync(":memory:");
  const kv = new Map<string, unknown>();
  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const stmt = database.prepare(query);
      const isSelect = /^\s*SELECT/i.test(query);
      if (isSelect) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return {
          toArray: () => rows,
          one: () => rows[0],
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      }
      stmt.run(...(bindings as never[]));
      return {
        toArray: () => [],
        one: () => undefined,
        [Symbol.iterator]: () => [][Symbol.iterator](),
      };
    },
  };
  const state = {
    storage: {
      sql,
      get: async <T>(key: string) => kv.get(key) as T | undefined,
      put: async (key: string, val: unknown) => { kv.set(key, val); },
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      transactionSync: <T>(fn: () => T) => fn(),
    },
  } as unknown as DurableObjectState;
  return { database, state };
}

function createMockSource() {
  const date = "2026-12-07";
  const programRow = (no: number, time: string) =>
    `<tr><td><a href="/owpc/pc/race/racelist?rno=${no}&jcd=12&hd=20261207">${no}R</a></td><td>${time}</td>` +
    [1, 2, 3, 4, 5, 6].map((b) => `<td><div class="is-fs11">A1</div><a>選手${b}</a></td>`).join("") +
    `</tr>`;
  const contents: Record<string, () => string> = {
    index: () =>
      `<table><tbody><tr><td><img src="/text_place1_12.png" alt="住之江"></td>` +
      `<td><a href="/owpc/pc/race/raceindex?hd=20261207&jcd=12">開催</a></td></tr></tbody></table>`,
    raceindex: () => `<table><tbody>${programRow(1, "15:27")}${programRow(2, "15:57")}</tbody></table>`,
    beforeinfo: () =>
      `<div class="table1_boatImage1"><span class="table1_boatImage1Number">1</span>` +
      `<span class="table1_boatImage1Time">.12</span></div>`,
  };
  return {
    page: vi.fn(async (url: string) => {
      const parsed = new URL(url);
      const page = parsed.pathname.split("/").at(-1)!;
      return {
        html: contents[page]?.() ?? "",
        evidence: { url, fetchedAt: `${date}T08:00:00+09:00` },
      };
    }),
  };
}

describe("Hydrogen CLI ランナー", () => {
  it("新規会話と継続会話の引数を正しく組み立てる", () => {
    const fresh = buildHydrogenArgs({ model: "gemini-4-hydrogen-medium" });
    expect(fresh).toContain("--model");
    expect(fresh).toContain("gemini-4-hydrogen-medium");
    expect(fresh).not.toContain("--conversation");
    expect(fresh).toContain("--settings");

    const cont = buildHydrogenArgs({
      model: "gemini-4-hydrogen-medium",
      conversationId: "conv-123",
      allowShell: true,
    });
    expect(cont).toContain("--conversation");
    expect(cont).toContain("conv-123");
    expect(cont).not.toContain("--settings");
  });

  it("stream-json 出力から conversation_id と Markdown 本文を抽出する", () => {
    const stdout = [
      JSON.stringify({ event: "init", conversation_id: "conv-abc" }),
      JSON.stringify({ event: "step_update", step_update: { text_delta: "## 予想" } }),
      JSON.stringify({
        event: "result",
        result: { conversation_id: "conv-abc", status: "SUCCESS", response: "## 予想\n- 1-2-3" },
      }),
    ].join("\n");
    expect(parseHydrogenStream(stdout)).toEqual({
      conversationId: "conv-abc",
      response: "## 予想\n- 1-2-3",
    });
  });

  it("失敗時はエラーを投げる", () => {
    const failed = JSON.stringify({ event: "result", result: { status: "ERROR" } });
    expect(() => parseHydrogenStream(failed)).toThrow("HYDROGEN_RESULT_FAILED");
  });
});

describe("競艇番組同期と AI 予想チャットフロー", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("朝イチ番組同期と Hydrogen AI 予想・継続チャットが完結する", async () => {
    const { database, state } = createTestState();
    try {
      const source = createMockSource();
      const collector = new BoatCollector(state, source);
      const req = (path: string, method = "GET", body?: unknown) =>
        new Request(`https://example.test/api/boatrace/${path}`, {
          method,
          headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });

      // 1. 自動購入OFFのまま今日の番組を一括取得
      const syncRes = await collector.route(req("programs/sync?date=2026-12-07", "POST"));
      expect(syncRes.status).toBe(200);
      expect(await syncRes.json()).toMatchObject({
        date: "2026-12-07",
        venues: ["住之江"],
        races: 2,
        errors: [],
      });

      const listRes = await collector.route(req("races?date=2026-12-07"));
      expect((await listRes.json() as { races: unknown[] }).races).toHaveLength(2);

      // 2. レースページから AI 予想を実行（重複リクエストも抑止）
      const raceId = "2026-12-07-12-1";
      const predRes = await collector.route(req(`races/${raceId}/ai-chat`, "POST", { mode: "predict" }));
      expect(predRes.status).toBe(202);
      const predBody = await predRes.json() as { job: { id: string; status: string }; duplicate: boolean };
      expect(predBody.duplicate).toBe(false);
      expect(predBody.job.status).toBe("pending");

      const dupRes = await collector.route(req(`races/${raceId}/ai-chat`, "POST", { mode: "predict" }));
      expect(dupRes.status).toBe(200);
      expect((await dupRes.json() as { duplicate: boolean }).duplicate).toBe(true);

      // 3. ローカルワーカーがジョブを claim して完了報告
      const claim1 = await (await collector.route(req("ai-jobs/claim", "POST"))).json() as {
        job: { id: string; prompt: string; kind: string } | null;
        conversationId: string | null;
      };
      expect(claim1.job?.id).toBe(predBody.job.id);
      expect(claim1.job?.kind).toBe("predict");
      expect(claim1.job?.prompt).toContain("住之江 1R");
      expect(claim1.job?.prompt).toContain("B11研究指標");
      expect(claim1.conversationId).toBeNull();

      const comp1 = await collector.route(
        req(`ai-jobs/${claim1.job!.id}/complete`, "POST", {
          status: "completed",
          response: "## レース見解\n1号艇の逃げ信頼。",
          conversationId: "conv-race-1",
          model: "gemini-4-hydrogen-medium",
        }),
      );
      expect(comp1.status).toBe(200);

      // 4. 続けてチャットで質問すると前回の conversationId が引き継がれる
      const chatRes = await collector.route(
        req(`races/${raceId}/ai-chat`, "POST", { mode: "chat", message: "点数を絞るなら？" }),
      );
      expect(chatRes.status).toBe(202);

      const claim2 = await (await collector.route(req("ai-jobs/claim", "POST"))).json() as {
        job: { id: string; prompt: string; kind: string } | null;
        conversationId: string | null;
      };
      expect(claim2.job?.kind).toBe("chat");
      expect(claim2.job?.prompt).toBe("点数を絞るなら？");
      expect(claim2.conversationId).toBe("conv-race-1");

      await collector.route(
        req(`ai-jobs/${claim2.job!.id}/complete`, "POST", {
          status: "completed",
          response: "`1-2-3` と `1-3-2` の2点に絞れます。",
          conversationId: "conv-race-1",
        }),
      );

      // 5. チャット履歴の取得とリセット
      const history = await (await collector.route(req(`races/${raceId}/ai-chat`))).json() as {
        session: { conversationId: string } | null;
        messages: { role: string; content: string }[];
      };
      expect(history.session?.conversationId).toBe("conv-race-1");
      expect(history.messages).toHaveLength(4);
      expect(history.messages[1].content).toContain("1号艇の逃げ信頼");
      expect(history.messages[3].content).toContain("1-2-3");

      const delRes = await collector.route(req(`races/${raceId}/ai-chat`, "DELETE"));
      expect(delRes.status).toBe(200);
      const afterReset = await (await collector.route(req(`races/${raceId}/ai-chat`))).json() as {
        messages: unknown[];
      };
      expect(afterReset.messages).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it("buildBoatRacePredictionPrompt は出走表詳細（当地勝率・平均ST・モーター3連率）と分析の着眼点を含める", () => {
    const prompt = buildBoatRacePredictionPrompt({
      race: {
        id: "2026-12-07-24-1",
        date: "2026-12-07",
        venue: "24",
        venueName: "大村",
        number: 1,
        cutoff: "2026-12-07T15:16:00+09:00",
        entries: [
          { boat: 1, name: "岡 暢祐", grade_original: "B1" },
          { boat: 3, name: "浦田 信義", grade_original: "B1" },
          { boat: 5, name: "神田 達也", grade_original: "B1" },
        ],
        program: { url: "https://example.com", fetchedAt: "2026-12-07T08:00:00+09:00" },
      },
      racelist: [
        {
          boat: 3,
          racerId: "3226",
          name: "浦田 信義",
          grade: "B1",
          flyingCount: 0,
          lateCount: 0,
          avgSt: 0.19,
          nationalWinRate: 4.79,
          national2Rate: 26.97,
          national3Rate: 46.07,
          localWinRate: 5.77,
          local2Rate: 36.36,
          local3Rate: 59.09,
          motorNo: 77,
          motor2Rate: 32.77,
          motor3Rate: 47.9,
          boatNo: 53,
          boat2Rate: 26.26,
          boat3Rate: 45.45,
        },
        {
          boat: 5,
          racerId: "4457",
          name: "神田 達也",
          grade: "B1",
          flyingCount: 0,
          lateCount: 0,
          avgSt: 0.16,
          nationalWinRate: 4.59,
          national2Rate: 27.59,
          national3Rate: 43.1,
          localWinRate: 4.4,
          local2Rate: 26.67,
          local3Rate: 33.33,
          motorNo: 19,
          motor2Rate: 32.79,
          motor3Rate: 50.0,
          boatNo: 39,
          boat2Rate: 28.85,
          boat3Rate: 46.15,
        },
      ],
    });

    expect(prompt).toContain("## 出走表詳細（勝率・平均ST・モーター）");
    expect(prompt).toContain("5.77 (36.4%/59.1%)");
    expect(prompt).toContain("19号 (32.8%/50.0%)");
    expect(prompt).toContain("## 分析の着眼点");
    expect(prompt).toContain("当地巧者");
  });

  it("buildBoatRacePredictionPrompt は shadowPrediction に Hydro があれば数理モデル欄に含める", () => {
    const prompt = buildBoatRacePredictionPrompt({
      race: {
        id: "2026-12-07-24-7",
        date: "2026-12-07",
        venue: "24",
        venueName: "大村",
        number: 7,
        cutoff: "2026-12-07T18:04:00+09:00",
        entries: [{ boat: 1, name: "前田 翔", grade_original: "A1" }],
        program: { url: "https://example.com", fetchedAt: "2026-12-07T08:00:00+09:00" },
      },
      shadowPrediction: {
        schemaVersion: "b13-context-pl-shadow-v2",
        raceId: "2026-12-07-24-7",
        date: "2026-12-07",
        cutoff: "2026-12-07T18:04:00+09:00",
        frozenAt: "2026-12-07T08:52:00Z",
        mainModel: "B13v3Ex",
        virtualBudgetYen: 100000,
        hasPreCutoffExhibition: true,
        preUsedNoEx: false,
        inputs: {} as never,
        trainingCount: 1637,
        predictions: {
          B13v2Pre: { version: "v2", tickets: ["1-4-3"], top5: [{ combination: "1-4-3", probability: 0.06 }] },
          B13v2: { version: "v2", tickets: ["1-4-3"], top5: [{ combination: "1-4-3", probability: 0.06 }] },
          B13v2NoEx: { version: "v2", tickets: ["1-4-3"], top5: [{ combination: "1-4-3", probability: 0.06 }] },
          B13: { version: "v1", tickets: ["1-2-3"], top5: [{ combination: "1-2-3", probability: 0.04 }] },
          B01: { version: "b01", tickets: ["1-2-3", "1-3-2"] },
          B02: { version: "b02", tickets: ["1-2-3", "1-2-4"] },
          FIXED123: { version: "f123", tickets: ["1-2-3"] },
          Hydro: { version: "hydro-guts-pl-v1", tickets: ["1-3-4", "1-4-3"], top5: [{ combination: "1-3-4", probability: 0.096 }] },
        },
      },
    });

    expect(prompt).toContain("Hydro (ガッツ・相対ST)");
    expect(prompt).toContain("1-3-4(9.6%)");
  });
});
