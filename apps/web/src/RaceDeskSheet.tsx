// レース窓口: 開いているレースだけについて、質問、調べもの、不足の補完、予想の作り直しを頼む。
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Row } from "../../../packages/shared/src/domain";
import { PREDICTION_TICKET_LABELS, type PredictionPick } from "../../../packages/shared/src/prediction-desk";
import {
  RACE_DESK_FILL_TEXT, RACE_DESK_REVISE_TEXT, type RaceDeskRevision, type RaceDeskView,
} from "../../../packages/shared/src/race-desk";
import { BottomSheet } from "./MobileShell";
import { HoldConfirmButton } from "./Motion";
import "./front-desk.css";
import "./race-desk.css";

const STAGES = { ask: "資料を読んでいます", research: "ネットで調べています（数分かかります）", fill: "公式ページで不足を調べています（数分かかります）" };
const QUESTIONS = ["一番の不安材料は？", "距離が合わなそうな馬は？"];
/** 閉じても書きかけの文を残す。 */
const drafts = new Map<string, string>();
const clock = (iso: string) =>
  new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const picks = (list: PredictionPick[]) => list.map((p) => `${p.horse_number}番${p.horse_name}`).join("、") || "なし";

function Revision({ revision, locked, onAdopt }: { revision: RaceDeskRevision; locked: boolean; onAdopt: (version: number) => void }) {
  if (revision.status === "queued" || revision.status === "running")
    return <p className="fd-working" role="status">{revision.status === "running" ? "予想を作り直しています（数分かかります）" : "作り直しの順番を待っています"}</p>;
  if (revision.status === "failed") return <p className="rd-failed">予想を作り直せませんでした。もう一度頼んでください。</p>;
  if (revision.version === null) return <p>{revision.reply}</p>;
  const total = revision.bets.reduce((sum, b) => sum + b.suggested_amount_yen, 0);
  return (
    <>
      <p>{revision.reply}</p>
      <div className="rd-revision">
        <strong>作り直した予想（{revision.version}版）</strong>
        <dl>
          <dt>軸</dt><dd>{picks(revision.axis)}</dd>
          <dt>相手</dt><dd>{picks(revision.partners)}</dd>
          <dt>穴</dt><dd>{picks(revision.longshots)}</dd>
          <dt>買い目</dt>
          <dd>{revision.bets.length ? revision.bets.map((b, i) => (
            <span key={i}>{PREDICTION_TICKET_LABELS[b.ticket_type]} {b.selections.join("-")} {b.suggested_amount_yen.toLocaleString()}円</span>
          )) : "見送り"}</dd>
        </dl>
        {revision.missing.length > 0 && <details><summary>不足している情報（{revision.missing.length}件）</summary><p>{revision.missing.join("、")}</p></details>}
        {revision.adopted ? <p className="rd-adopted">採用済みです。</p> : locked ? <p className="fd-muted">発走したため採用できません。</p> : (
          <>
            <HoldConfirmButton className="primary" holdHint="長押しで、この予想を採用します" onConfirm={() => onAdopt(revision.version!)}>
              この予想を採用（長押し）
            </HoldConfirmButton>
            <small>{total ? `仮想購入に${total.toLocaleString()}円を追加で記録します。先に記録した購入は残ります。` : "仮想購入は記録しません。"}</small>
          </>
        )}
      </div>
    </>
  );
}

export function RaceDeskSheet({ api, raceId, title, onClose, onChanged }: {
  api: (path: string, body?: unknown) => Promise<Row>;
  raceId: string;
  title: string;
  onClose: () => void;
  /** 補完や採用でレースの内容が変わったとき。 */
  onChanged: () => void;
}) {
  const [view, setView] = useState<RaceDeskView | null>(null);
  const [text, setText] = useState(drafts.get(raceId) ?? "");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const callbacks = useRef({ api, onChanged });
  callbacks.current = { api, onChanged };
  const log = useRef<HTMLDivElement>(null);
  const seen = useRef<number | null>(null);
  const route = `/race-desk/races/${encodeURIComponent(raceId)}`;

  const show = useCallback((next: RaceDeskView) => {
    const changes = next.messages.filter((m) => m.data_changed).length;
    if (seen.current !== null && changes > seen.current) callbacks.current.onChanged();
    seen.current = changes;
    setView(next);
    setError("");
  }, []);
  const load = useCallback(async () => {
    try { show((await callbacks.current.api(route)) as unknown as RaceDeskView); }
    catch (e) { setError(e instanceof Error ? e.message : "窓口を読み込めません"); }
  }, [route, show]);
  useEffect(() => { void load(); }, [load]);

  const revising = Boolean(view?.messages.some((m) => m.revision?.status === "queued" || m.revision?.status === "running"));
  const waiting = Boolean(view?.active) || revising;
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, waiting ? 4000 : 30_000);
    return () => window.clearInterval(timer);
  }, [load, waiting]);
  const count = view?.messages.length ?? 0;
  useEffect(() => { const sheet = log.current?.closest(".sheet"); if (sheet) sheet.scrollTop = sheet.scrollHeight; }, [count, waiting]);

  const write = (value: string) => { setText(value); drafts.set(raceId, value); };
  async function send(message: string): Promise<boolean> {
    if (!message.trim() || sending || waiting) return false;
    setSending(true);
    try {
      show((await api(route, { text: message.trim() })) as unknown as RaceDeskView);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "送信できませんでした");
      return false;
    } finally { setSending(false); }
  }
  async function adopt(raceKey: string, version: number) {
    setSending(true);
    try {
      await api("/prediction-desk/revisions/register", { race_key: raceKey, version });
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "採用できませんでした");
    } finally { setSending(false); }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send(text).then((ok) => ok && write(""));
  };
  const busy = sending || waiting || !view;

  return (
    <BottomSheet title={`${title}の窓口`} onClose={onClose}>
      <div className="fd rd">
        {error && <div className="alert" role="alert">{error}</div>}
        {!view && !error && <p role="status">読み込み中</p>}
        {view && !view.runner.online && (
          <div className="alert">PCの予想ランナーが動いていません。依頼は受け付けますが、処理はランナーが動いてから始まります。</div>
        )}
        {view && (
          <div className="fd-log" ref={log} aria-live="polite">
            {!view.messages.length && (
              <p className="fd-muted">{title}だけを扱います。{view.started ? "発走後なので、質問だけできます。" : "質問のほか、「1番の前走を調べて」「1番を外して予想を変えて」のように頼めます。"}</p>
            )}
            {view.messages.map((m) => (
              <div key={m.id} className={`fd-msg ${m.role}${m.tone === "error" ? " error" : ""}`}>
                {(!m.revision || m.revision.version === null || m.sources?.length || m.data_changed) && <p>{m.text}</p>}
                {m.revision && <Revision revision={m.revision} locked={view.started || sending} onAdopt={(v) => void adopt(m.revision!.race_key, v)} />}
                {Boolean(m.sources?.length) && (
                  <ul className="rd-sources">{m.sources!.map((s) => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a></li>)}</ul>
                )}
                <small>{clock(m.created_at)}{m.model ? ` ${m.model}` : ""}</small>
              </div>
            ))}
            {view.active && <p className="fd-working" role="status">{view.active.status === "running" ? STAGES[view.active.stage] : "順番を待っています"}</p>}
          </div>
        )}
        <div className="rd-ask">
          <div className="fd-quick">
            {view && !view.started && (
              <>
                <button type="button" disabled={busy} onClick={() => void send(RACE_DESK_FILL_TEXT)}>足りない情報を補う</button>
                <button type="button" disabled={busy} onClick={() => void send(RACE_DESK_REVISE_TEXT)}>予想を作り直す</button>
              </>
            )}
            {QUESTIONS.map((q) => <button key={q} type="button" disabled={busy} onClick={() => void send(q)}>{q}</button>)}
          </div>
          <form className="fd-form" onSubmit={submit}>
            <input aria-label={`${title}の窓口へのメッセージ`} placeholder={`${title}について聞く`} value={text} maxLength={500} onChange={(e) => write(e.target.value)} />
            <button className="primary" disabled={busy || !text.trim()}>送信</button>
          </form>
          {view && <small className="fd-muted">ネットを使う処理は、本日{view.web_used}/{view.web_limit}回です。</small>}
        </div>
      </div>
    </BottomSheet>
  );
}
