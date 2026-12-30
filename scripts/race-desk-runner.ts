// レース窓口のジョブを1件処理する。調べものと補完は、そのレースの資料だけを渡して行う。
import path from "node:path";
import { obj, rows, str, type Row } from "../packages/shared/src/domain";
import {
  buildRaceDeskPrompt, buildRaceResearchPrompt, describeFill, parseRaceDeskPlan, parseSources, parseSummarySites,
  type RaceDeskFacts, type RaceDeskMessage, type RaceDeskSource,
} from "../packages/shared/src/race-desk";
import { configuredCodexModel } from "./ai-child-env";
import { gapHints } from "./csv-run-fill";
import { invokeDesk, readable, type FrontDeskRunnerContext } from "./front-desk-runner";
import { blobSha } from "./github-bridge";
import { enrichedReference, historyPrompt } from "./local-history-research";
import { immutableLocalFile, withMemory } from "./local-prediction-worker";

export interface RaceDeskJobInput {
  job_id: string;
  race_id: string;
  kind: "ask" | "fill";
  question: string;
  attempts: number;
}
export type RaceDeskRunnerContext = Omit<FrontDeskRunnerContext, "history"> & { history?: RaceDeskMessage[]; webLeft: number };

/** 補完には数分かかるため、発走までこれより短ければ行わない。 */
const FILL_MARGIN_MS = 10 * 60_000;

export async function processRaceDeskJob(job: RaceDeskJobInput, context: RaceDeskRunnerContext): Promise<Row> {
  const route = `/race-desk/jobs/${encodeURIComponent(job.job_id)}`;
  try {
    const body = await answer(job, context, (stage) => context.api(`${route}/stage`, { stage }));
    await context.api(`${route}/complete`, body);
    return { status: "completed", kind: "race-desk", job_id: job.job_id, selected_model: body.model ?? null };
  } catch (error) {
    // 本番の原因調査用に、画面へ出さない内部の理由はログへ残す。
    const detail = error instanceof Error ? error.message.slice(0, 200) : "UNKNOWN";
    await context.api(`${route}/fail`, { error: readable(error) }).catch(() => ({}));
    return { status: "failed", kind: "race-desk", job_id: job.job_id, error: detail };
  }
}

async function answer(job: RaceDeskJobInput, context: RaceDeskRunnerContext, enter: (stage: "research" | "fill") => Promise<Row>): Promise<Row> {
  const clock = context.now ?? (() => new Date());
  const facts = obj((await context.api(`/race-desk/facts?race_id=${encodeURIComponent(job.race_id)}`)).facts) as unknown as RaceDeskFacts;
  if (job.kind === "fill") {
    await enter("fill");
    const filled = await fill(job, context, facts, []);
    return { reply: filled.text, data_changed: filled.changed, model: filled.model };
  }
  const history = context.history ?? [];
  const { raw, model } = await invokeDesk(job, context, buildRaceDeskPrompt({
    facts, history, question: job.question, now: clock().toISOString(), webLeft: context.webLeft,
  }), false);
  const plan = parseRaceDeskPlan(raw, facts, context.webLeft);
  let usedModel = model;
  let changed = false;
  let sources: RaceDeskSource[] = [];
  const parts: string[] = [];
  const learned: string[] = [];
  // 途中の作業に失敗しても、できたところまでを伝える。
  if (plan.fill) {
    await enter("fill");
    try {
      const filled = await fill(job, context, facts, plan.fill);
      parts.push(filled.text);
      changed = filled.changed;
      usedModel = filled.model ?? model;
    } catch (error) {
      console.warn(`[race-desk] fill failed: ${error instanceof Error ? error.message.slice(0, 200) : "UNKNOWN"}`);
      parts.push(`情報を補えませんでした。${readable(error)}。`);
    }
  }
  if (plan.research) {
    await enter("research");
    try {
      const found = await invokeDesk(job, context, buildRaceResearchPrompt({
        facts, history, question: job.question, topic: plan.research, now: clock().toISOString(),
      }), true, "-research");
      const reply = str(found.raw, "reply").slice(0, 2000);
      sources = parseSources(found.raw.sources);
      const sites = parseSummarySites(found.raw.summary_sites);
      parts.push(sources.length ? reply : `${reply}\n${sites.length
        ? `（検索結果の要約によります。出どころ: ${sites.join("、")}。ページ自体は開いていません）` : "（確かめられた出典はありません）"}`);
      learned.push(reply);
      usedModel = found.model;
    } catch (error) {
      console.warn(`[race-desk] research failed: ${error instanceof Error ? error.message.slice(0, 200) : "UNKNOWN"}`);
      parts.push(`ネットで調べられませんでした。${readable(error)}。`);
    }
  }
  return {
    reply: parts.length ? parts.join("\n\n") : plan.reply,
    revise: plan.revise ? [plan.revise, ...learned.map((t) => `調べて分かったこと（未検証）: ${t}`)].join("\n") : null,
    sources: sources as unknown as Row[], data_changed: changed, model: usedModel,
  };
}

/** 日次ワーカーの近走調査と同じ指示・検証・保存口で、足りない項目だけを補う。 */
async function fill(job: RaceDeskJobInput, context: RaceDeskRunnerContext, facts: RaceDeskFacts, wanted: number[]) {
  const { api } = context;
  const clock = context.now ?? (() => new Date());
  if (!facts.snapshot_id) throw new Error("このレースは公式の出馬表が未取得のため、土台がなく補えません");
  const start = Date.parse(String(facts.race.start_at));
  if (start - clock().getTime() < FILL_MARGIN_MS) throw new Error("発走まで10分を切っているため補いません");
  const pack = await api("/race-import/pack", { snapshot_id: facts.snapshot_id });
  const research = obj(pack.research);
  const day = str(obj(pack.race), "race_date_jst");
  const before = await api("/local-predictions/entity-memory", { snapshot_id: facts.snapshot_id });
  const known = rows(before.horses);
  // 初回の調査では全頭を調べる。一部だけだと、日次ワーカーが残りの馬も調査済みとみなすため。
  const first = !research.history_version;
  const need = gapHints(known, new Set()).filter((h) =>
    (first || !wanted.length || wanted.includes(Number(h.horse_number))) &&
    (Number(h.runs_to_find) > 0 || rows(h.missing_fields).length > 0 || h.jockey_leaderboard_needed === true));
  if (!need.length && research.going && research.weather)
    return { text: "近走と騎手の成績、馬場、天候はそろっているので、補う項目はありませんでした。", changed: false, model: null };
  const { raw, model } = await invokeDesk(job, context, `現在UTC ${clock().toISOString()}。\n${historyPrompt}
need は不足している馬とその項目。need に無い馬は調べず、返さない。saved_runs の日付の走は missing_fields に挙げた項目だけを調べ、日付と見つけた項目と出典URLだけを返す。runs_to_find の数だけ新しい走を探す（0なら探さない）。jockey_leaderboard_needed がfalseの騎手は調べない。
${JSON.stringify({
    race: pack.race, course: pack.course, track: pack.track, source_url: research.source_url,
    entries: rows(pack.entries).map(({ horse_number, horse_name, jockey_name, status }) => ({ horse_number, horse_name, jockey_name, status })),
    need,
  })}`, true, "-fill");
  if (raw.blocked) throw new Error(`公式ページで確認できませんでした（${String(raw.reason ?? "理由不明").slice(0, 200)}）`);
  const captured = clock().toISOString();
  if (start <= Date.parse(captured)) throw new Error("すでに発走しています");
  const reference = enrichedReference(pack, withMemory({ ...raw, horses: Array.isArray(raw.horses) ? raw.horses : [] }, known), day, captured,
    research.local_stats ? obj(research.local_stats) : null, research.jockey_stats ? obj(research.jockey_stats) : null);
  const fresh = obj(reference.research);
  if (!rows(fresh.track_notes).length && Array.isArray(research.track_notes))
    fresh.track_notes = rows(research.track_notes).map((t) => ({ ...t, source_checked_at: captured }));
  const conditions = { going: [research.going ?? null, fresh.going ?? null], weather: [research.weather ?? null, fresh.weather ?? null] } as Parameters<typeof describeFill>[2];
  const found = rows(Array.isArray(raw.horses) ? raw.horses : []).some((h) => rows(h.recent_runs ?? []).length || rows(h.jockey_notes ?? []).length);
  if (!found && fresh.going === (research.going ?? null) && fresh.weather === (research.weather ?? null))
  {
    const nothing = describeFill(before, before, conditions);
    const why = (Array.isArray(raw.limitations) ? raw.limitations : []).find((v): v is string => typeof v === "string" && Boolean(v.trim()));
    // AIの説明はコマンド名などを含むため、画面には出さずログに残す。
    if (why) console.warn(`[race-desk] fill found nothing: ${why.trim().slice(0, 200)}`);
    return { ...nothing, text: `${nothing.text}\n補えるのは、公式ページを開いて確かめられた情報だけです。今回は確かめられたものがありませんでした。`, model };
  }

  // 日次ワーカーと同じ取込口・同じパスで登録する。ワーカーが後で読んでも同じ受領記録が返る。
  const file = `daily/${day}/morning-reference-v${Date.parse(captured) + Number(reference.race_no)}.json`;
  const content = JSON.stringify({
    schema_version: "1", report_type: "chatgpt_daily_reference", core_importable: false, date_jst: day, generated_at: captured,
    workflow_version: "research-v1", producer: "codex_cli", model: configuredCodexModel(),
    collected_by: "race-desk", collector_model: model, races: [reference],
  });
  const receipt = await api("/github-bridge/reference-register", {
    path: file, sha: blobSha(content), repository: "local/codex", document: JSON.parse(content),
  });
  const saved = rows(receipt.races)[0];
  if (saved?.status !== "pack_ready") {
    const issues = Array.isArray(saved?.issues) ? saved.issues.filter((v) => typeof v === "string") : [];
    throw new Error(`調べた内容をDBに登録できませんでした（${String(issues.at(-1) ?? "理由不明").slice(0, 200)}）`);
  }
  await immutableLocalFile(context.exchange, file, content);
  await api("/local-predictions/entity-memory/save", { snapshot_id: saved.snapshot_id!, pack_hash: saved.pack_hash! });
  const after = await api("/local-predictions/entity-memory", { snapshot_id: saved.snapshot_id! });
  return { ...describeFill(before, after, conditions), model };
}

export const raceDeskWorkDir = (workDir: string) => path.join(workDir, "race-desk");
