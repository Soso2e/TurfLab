import type { BoatRecord } from "../../../packages/shared/src/boatrace";
import type { B11ResearchRecord } from "../../../packages/shared/src/boatrace-b11";
import type { ExhibitionTendency } from "../../../packages/shared/src/boatrace-b13-v2";
import { HYDROENS_SELECTION_REASONS } from "../../../packages/shared/src/hydroens-selection";
import type { ShadowPredictionRecord } from "./boatrace-collector";
import type { RacelistEntry } from "./boatrace-official";

export const DEFAULT_BOAT_AI_MODEL = "gemini-4-hydrogen-medium";
const STALE_JOB_MS = 10 * 60_000;

export interface BoatAiSession {
  raceId: string;
  conversationId: string | null;
  model: string;
  updatedAt: string;
}

export interface BoatAiMessage {
  id: number;
  raceId: string;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  jobId: string | null;
  createdAt: string;
}

export interface BoatAiJob {
  id: string;
  raceId: string;
  kind: "predict" | "chat";
  prompt: string;
  status: "pending" | "running" | "completed" | "failed";
  model: string;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export function initializeBoatAiTables(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS boat_ai_sessions (
    race_id TEXT PRIMARY KEY,
    conversation_id TEXT,
    model TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS boat_ai_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    race_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    model TEXT,
    job_id TEXT,
    created_at TEXT NOT NULL
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS boat_ai_messages_race ON boat_ai_messages(race_id, id)");
  sql.exec(`CREATE TABLE IF NOT EXISTS boat_ai_jobs (
    id TEXT PRIMARY KEY,
    race_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    model TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS boat_ai_jobs_status ON boat_ai_jobs(status, created_at)");
}

function jstTime(iso: string | null | undefined): string {
  if (!iso) return "未取得";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "未取得";
  return new Date(ms).toLocaleTimeString("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }) + " JST";
}

function fmtRate(win: number | null | undefined, r2: number | null | undefined, r3: number | null | undefined): string {
  const w = win !== null && win !== undefined ? win.toFixed(2) : "—";
  const p2 = r2 !== null && r2 !== undefined ? r2.toFixed(1) : "—";
  const p3 = r3 !== null && r3 !== undefined ? r3.toFixed(1) : "—";
  return `${w} (${p2}%/${p3}%)`;
}

export function buildBoatRacePredictionPrompt(input: {
  race: BoatRecord;
  research?: B11ResearchRecord | null;
  exhibitionTendency?: ExhibitionTendency | null;
  shadowPrediction?: ShadowPredictionRecord | null;
  racelist?: readonly RacelistEntry[] | null;
}): string {
  const { race, research, exhibitionTendency, shadowPrediction, racelist } = input;
  const entries = race.freeze?.entries ?? race.entries;
  const lines: string[] = [];

  lines.push("あなたは競艇予想AI（Hydrogen）です。");
  lines.push("以下の公式スクレイピングデータ（出走表・スタート展示）と、TurfLabの数理モデル予測結果を総合的に分析し、ユーザーに見やすいMarkdown形式で予想レポートを作成してください。");
  lines.push("");
  lines.push("## 対象レース情報");
  lines.push(`- レースID: ${race.id}`);
  lines.push(`- 開催日: ${race.date}`);
  lines.push(`- 場・レース: ${race.venueName} ${race.number}R`);
  lines.push(`- 締切予定: ${jstTime(race.freeze?.cutoff ?? race.cutoff)}`);
  lines.push("");
  lines.push("## 出走表・スタート展示");
  lines.push("| 艇 | 選手名 | 級別 | 展示進入 | 展示ST | 展示タイム | チルト |");
  lines.push("|---:|---|---|---|---|---:|---:|");
  for (const entry of entries) {
    const frozen = race.freeze?.entries.find((e) => e.boat === entry.boat);
    const shown = race.exhibition?.entries.find((e) => e.boat === entry.boat);
    const course = frozen?.exhibitionCourse ?? shown?.course ?? null;
    const st = frozen?.exhibitionST ?? shown?.st ?? null;
    const exTime = frozen?.exhibitionSeconds ?? race.exhibition?.times?.[entry.boat] ?? null;
    const tilt = frozen?.exhibitionTilt ?? race.exhibition?.tilts?.[entry.boat] ?? null;
    const tiltStr = tilt !== null && tilt !== undefined ? (tilt > 0 ? `+${tilt.toFixed(1)}` : tilt.toFixed(1)) : "—";
    lines.push(
      `| ${entry.boat} | ${entry.name || "未取得"} | ${entry.grade_original ?? "—"} | ${course ?? "—"} | ${st || "—"} | ${exTime !== null && exTime !== undefined ? exTime.toFixed(2) : "—"} | ${tiltStr} |`,
    );
  }
  lines.push("");

  if (racelist && racelist.length > 0) {
    lines.push("## 出走表詳細（勝率・平均ST・モーター）");
    lines.push("| 艇 | 選手名 | F/L | 平均ST | 全国勝率(2連/3連) | 当地勝率(2連/3連) | モーター(2連/3連) |");
    lines.push("|---:|---|---|---:|---|---|---|");
    for (const entry of entries) {
      const rl = racelist.find((r) => r.boat === entry.boat);
      if (!rl) continue;
      const fl = `${rl.flyingCount !== null ? `F${rl.flyingCount}` : "F—"}/${rl.lateCount !== null ? `L${rl.lateCount}` : "L—"}`;
      const avgSt = rl.avgSt !== null ? rl.avgSt.toFixed(2) : "—";
      const nat = fmtRate(rl.nationalWinRate, rl.national2Rate, rl.national3Rate);
      const loc = fmtRate(rl.localWinRate, rl.local2Rate, rl.local3Rate);
      const motNo = rl.motorNo !== null ? `${rl.motorNo}号` : "—";
      const mot2 = rl.motor2Rate !== null ? `${rl.motor2Rate.toFixed(1)}%` : "—";
      const mot3 = rl.motor3Rate !== null ? `${rl.motor3Rate.toFixed(1)}%` : "—";
      lines.push(`| ${entry.boat} | ${rl.name || entry.name || "未取得"} | ${fl} | ${avgSt} | ${nat} | ${loc} | ${motNo} (${mot2}/${mot3}) |`);
    }
    lines.push("");
  }

  if (exhibitionTendency && exhibitionTendency.scenario !== "unavailable") {
    lines.push("## 展示傾向シグナル");
    lines.push(`- シナリオ: ${exhibitionTendency.label}`);
    lines.push(`- 要約: ${exhibitionTendency.summary}`);
    if (exhibitionTendency.highlights.length > 0) {
      lines.push(`- 注目点: ${exhibitionTendency.highlights.join(" / ")}`);
    }
    lines.push("");
  }

  lines.push("## TurfLab 数理モデル予測");
  if (shadowPrediction) {
    lines.push(`- 凍結時刻: ${jstTime(shadowPrediction.frozenAt)} (学習標本数: ${shadowPrediction.trainingCount}R)`);
    if (shadowPrediction.selection) {
      lines.push(`- 従来の適性判定 (Hydroの確率): ${shadowPrediction.selection.recommended ? "購入推奨" : "見送り寄り"} (スコア ${shadowPrediction.selection.score.toFixed(2)}, tier: ${shadowPrediction.selection.tier})${shadowPrediction.selection.reasons.length ? ` — ${shadowPrediction.selection.reasons.join("・")}` : ""}`);
    }
    const candidate = shadowPrediction.hydroEnsSelection;
    if (candidate) {
      lines.push(`- HydroEnsの検証用選別: ${candidate.selected ? "購入候補" : "見送り"} (${HYDROENS_SELECTION_REASONS[candidate.reason]})`);
    }
    const formatTop5 = (name: string, model?: { tickets: string[]; top5: { combination: string; probability: number }[] }) => {
      if (!model) return;
      const top = model.top5.map((p) => `${p.combination}(${(p.probability * 100).toFixed(1)}%)`).join(", ");
      lines.push(`- ${name}: 買い目候補 [${model.tickets.join(", ")}] / Top5: ${top}`);
    };
    formatTop5("HydroEns (本番メイン・アンサンブル)", shadowPrediction.predictions.HydroEns);
    formatTop5("Hydro (ガッツ・相対ST)", shadowPrediction.predictions.Hydro);
    formatTop5("B13v3Ex (展示傾向)", shadowPrediction.predictions.B13v3Ex);
    if (!shadowPrediction.predictions.HydroEns) {
      formatTop5("B13Ens (旧アンサンブル)", shadowPrediction.predictions.B13Ens);
      formatTop5("B13v4 (旧展開・2着強化)", shadowPrediction.predictions.B13v4);
    }
  } else {
    lines.push("- シャドウモデル予測はまだ凍結されていません（出走表と級別・展示のみで評価してください）。");
  }

  if (research) {
    const f = research.evaluation.features;
    const b11 = research.evaluation.b11;
    const b11Text = b11.status === "bet" ? b11.tickets.join(", ") : b11.status === "skip" ? `見送り(${b11.reason})` : "未判定";
    lines.push(`- B11研究指標: σ=${f.sigma !== null ? f.sigma.toFixed(2) : "未判定"}, 級別平均=${f.mean !== null ? f.mean.toFixed(2) : "未判定"}, 判定=${b11Text}`);
    if (research.evaluation.courseGate) {
      lines.push(`- 進入ゲート: ${research.evaluation.courseGate.status} (${research.evaluation.courseGate.exhibitionOrder ?? "未取得"})`);
    }
  }
  lines.push("");

  if (race.freeze) {
    lines.push("## 凍結オッズ（参考）");
    lines.push(`- 2連単 (1号艇頭): ${race.freeze.exacta.map((t) => `${t.combination}=${t.odds.toFixed(1)}倍`).join(", ")}`);
    lines.push(`- 3連単 (調整案): ${race.freeze.plans.adjusted.tickets.map((t) => `${t.combination}=${t.odds.toFixed(1)}倍`).join(", ")}`);
    lines.push("");
  }

  lines.push("## 分析の着眼点");
  lines.push("- **当地成績（当地勝率・当地3連率）**: 全国勝率だけでなく当地成績が突出している「当地巧者」は、展示タイムが平凡でも連対・3着に浮上しやすい。");
  lines.push("- **平均STとモーター3連率**: 外枠でも平均STが早くモーター3連率（例: 45〜50%超）が高い艇は、2・3着の穴（紐）として積極的に評価する。");
  lines.push("- **展示Fと本番のギャップ**: 1号艇が展示でFを出している場合は本番でスタートを控えるリスクに留意しつつ、場特性（イン有利水面等）も踏まえて頭固定か相手探しを見極める。");
  lines.push("");
  lines.push("## 出力フォーマット指示");
  lines.push("以下の見出し構成で、簡潔かつ根拠を明確にしたMarkdownレポートを出力してください（JSONではなくMarkdownで回答すること）。");
  lines.push("1. `## レース見解・展開予想`（イン逃げ信頼度・差し/まくり警戒・展示の気配）");
  lines.push("2. `## 各艇評価`（注目艇と軽視する艇の理由）");
  lines.push("3. `## 数理モデルの解釈`（HydroEns / Hydro / B13v3Ex の見解が一致しているか、割れているか）");
  lines.push("4. `## 推奨買い目・狙い方`（本線・押さえ・見送り判断と点数）");

  return lines.join("\n");
}

export class BoatAiService {
  constructor(private readonly sql: SqlStorage) {}

  initialize() {
    initializeBoatAiTables(this.sql);
  }

  private recoverStaleJobs(nowMs = Date.now()) {
    const cutoffIso = new Date(nowMs - STALE_JOB_MS).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    this.sql.exec(
      `UPDATE boat_ai_jobs
       SET status = 'failed', error = 'ジョブがタイムアウトしました（ワーカー応答なし）', finished_at = ?
       WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?`,
      nowIso,
      cutoffIso,
    );
  }

  getChat(raceId: string): {
    session: BoatAiSession | null;
    messages: BoatAiMessage[];
    activeJob: BoatAiJob | null;
  } {
    this.initialize();
    this.recoverStaleJobs();

    const sessionRow = this.sql.exec<{
      race_id: string;
      conversation_id: string | null;
      model: string;
      updated_at: string;
    }>("SELECT * FROM boat_ai_sessions WHERE race_id = ?", raceId).toArray()[0];

    const messageRows = this.sql.exec<{
      id: number;
      race_id: string;
      role: "user" | "assistant";
      content: string;
      model: string | null;
      job_id: string | null;
      created_at: string;
    }>("SELECT * FROM boat_ai_messages WHERE race_id = ? ORDER BY id ASC", raceId).toArray();

    const jobRow = this.sql.exec<{
      id: string;
      race_id: string;
      kind: "predict" | "chat";
      prompt: string;
      status: "pending" | "running" | "completed" | "failed";
      model: string;
      error: string | null;
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
    }>(
      `SELECT * FROM boat_ai_jobs
       WHERE race_id = ?
       ORDER BY created_at DESC LIMIT 1`,
      raceId,
    ).toArray()[0];

    return {
      session: sessionRow
        ? {
            raceId: sessionRow.race_id,
            conversationId: sessionRow.conversation_id,
            model: sessionRow.model,
            updatedAt: sessionRow.updated_at,
          }
        : null,
      messages: messageRows.map((row) => ({
        id: row.id,
        raceId: row.race_id,
        role: row.role,
        content: row.content,
        model: row.model,
        jobId: row.job_id,
        createdAt: row.created_at,
      })),
      activeJob: jobRow
        ? {
            id: jobRow.id,
            raceId: jobRow.race_id,
            kind: jobRow.kind,
            prompt: jobRow.prompt,
            status: jobRow.status,
            model: jobRow.model,
            error: jobRow.error,
            createdAt: jobRow.created_at,
            startedAt: jobRow.started_at,
            finishedAt: jobRow.finished_at,
          }
        : null,
    };
  }

  enqueueJob(input: {
    raceId: string;
    kind: "predict" | "chat";
    prompt: string;
    displayUserMessage: string;
    model?: string;
    nowIso?: string;
  }): { job: BoatAiJob; duplicate: boolean } {
    this.initialize();
    this.recoverStaleJobs();

    const existing = this.sql.exec<{
      id: string;
      race_id: string;
      kind: "predict" | "chat";
      prompt: string;
      status: "pending" | "running" | "completed" | "failed";
      model: string;
      error: string | null;
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
    }>(
      `SELECT * FROM boat_ai_jobs
       WHERE race_id = ? AND status IN ('pending', 'running')
       ORDER BY created_at DESC LIMIT 1`,
      input.raceId,
    ).toArray()[0];

    if (existing) {
      return {
        duplicate: true,
        job: {
          id: existing.id,
          raceId: existing.race_id,
          kind: existing.kind,
          prompt: existing.prompt,
          status: existing.status,
          model: existing.model,
          error: existing.error,
          createdAt: existing.created_at,
          startedAt: existing.started_at,
          finishedAt: existing.finished_at,
        },
      };
    }

    const nowIso = input.nowIso ?? new Date().toISOString();
    const model = input.model?.trim() || DEFAULT_BOAT_AI_MODEL;
    const jobId = crypto.randomUUID();

    this.sql.exec(
      `INSERT INTO boat_ai_jobs (id, race_id, kind, prompt, status, model, error, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?, NULL, NULL)`,
      jobId,
      input.raceId,
      input.kind,
      input.prompt,
      model,
      nowIso,
    );

    this.sql.exec(
      `INSERT INTO boat_ai_messages (race_id, role, content, model, job_id, created_at)
       VALUES (?, 'user', ?, ?, ?, ?)`,
      input.raceId,
      input.displayUserMessage,
      model,
      jobId,
      nowIso,
    );

    if (input.kind === "predict") {
      // Starting a fresh prediction resets any previous conversation_id so Hydrogen
      // gets the full up-to-date race context cleanly.
      this.sql.exec(
        `INSERT INTO boat_ai_sessions (race_id, conversation_id, model, updated_at)
         VALUES (?, NULL, ?, ?)
         ON CONFLICT(race_id) DO UPDATE SET conversation_id = NULL, model = excluded.model, updated_at = excluded.updated_at`,
        input.raceId,
        model,
        nowIso,
      );
    }

    return {
      duplicate: false,
      job: {
        id: jobId,
        raceId: input.raceId,
        kind: input.kind,
        prompt: input.prompt,
        status: "pending",
        model,
        error: null,
        createdAt: nowIso,
        startedAt: null,
        finishedAt: null,
      },
    };
  }

  resetChat(raceId: string) {
    this.initialize();
    this.sql.exec("DELETE FROM boat_ai_messages WHERE race_id = ?", raceId);
    this.sql.exec("DELETE FROM boat_ai_sessions WHERE race_id = ?", raceId);
    this.sql.exec("DELETE FROM boat_ai_jobs WHERE race_id = ?", raceId);
  }

  claimNextJob(nowIso = new Date().toISOString()): {
    job: BoatAiJob;
    conversationId: string | null;
  } | null {
    this.initialize();
    this.recoverStaleJobs();

    const row = this.sql.exec<{
      id: string;
      race_id: string;
      kind: "predict" | "chat";
      prompt: string;
      status: "pending" | "running" | "completed" | "failed";
      model: string;
      error: string | null;
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
    }>(
      `SELECT * FROM boat_ai_jobs
       WHERE status = 'pending'
       ORDER BY created_at ASC LIMIT 1`,
    ).toArray()[0];

    if (!row) return null;

    this.sql.exec(
      "UPDATE boat_ai_jobs SET status = 'running', started_at = ? WHERE id = ?",
      nowIso,
      row.id,
    );

    const session = this.sql.exec<{ conversation_id: string | null }>(
      "SELECT conversation_id FROM boat_ai_sessions WHERE race_id = ?",
      row.race_id,
    ).toArray()[0];

    return {
      job: {
        id: row.id,
        raceId: row.race_id,
        kind: row.kind,
        prompt: row.prompt,
        status: "running",
        model: row.model,
        error: null,
        createdAt: row.created_at,
        startedAt: nowIso,
        finishedAt: null,
      },
      conversationId: row.kind === "chat" ? (session?.conversation_id ?? null) : null,
    };
  }

  completeJob(
    jobId: string,
    payload: {
      status: "completed" | "failed";
      response?: string;
      conversationId?: string | null;
      model?: string;
      error?: string;
      nowIso?: string;
    },
  ): BoatAiJob | null {
    this.initialize();
    const row = this.sql.exec<{
      id: string;
      race_id: string;
      kind: "predict" | "chat";
      prompt: string;
      status: "pending" | "running" | "completed" | "failed";
      model: string;
      error: string | null;
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
    }>("SELECT * FROM boat_ai_jobs WHERE id = ?", jobId).toArray()[0];

    if (!row) return null;

    const nowIso = payload.nowIso ?? new Date().toISOString();
    const model = payload.model?.trim() || row.model;

    if (payload.status === "completed") {
      const responseText = (payload.response ?? "").trim();
      this.sql.exec(
        "UPDATE boat_ai_jobs SET status = 'completed', model = ?, error = NULL, finished_at = ? WHERE id = ?",
        model,
        nowIso,
        jobId,
      );
      if (responseText) {
        this.sql.exec(
          `INSERT INTO boat_ai_messages (race_id, role, content, model, job_id, created_at)
           VALUES (?, 'assistant', ?, ?, ?, ?)`,
          row.race_id,
          responseText,
          model,
          jobId,
          nowIso,
        );
      }
      this.sql.exec(
        `INSERT INTO boat_ai_sessions (race_id, conversation_id, model, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(race_id) DO UPDATE SET
           conversation_id = COALESCE(excluded.conversation_id, boat_ai_sessions.conversation_id),
           model = excluded.model,
           updated_at = excluded.updated_at`,
        row.race_id,
        payload.conversationId ?? null,
        model,
        nowIso,
      );
    } else {
      const errorMsg = (payload.error ?? "Hydrogen CLI 実行に失敗しました").slice(0, 500);
      this.sql.exec(
        "UPDATE boat_ai_jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?",
        errorMsg,
        nowIso,
        jobId,
      );
    }

    return {
      id: row.id,
      raceId: row.race_id,
      kind: row.kind,
      prompt: row.prompt,
      status: payload.status,
      model,
      error: payload.status === "failed" ? (payload.error ?? "Hydrogen CLI 実行に失敗しました").slice(0, 500) : null,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: nowIso,
    };
  }
}
