// 総合窓口: 足りないレースの取得を頼み、本日の取得済みレースの自信度・偏りを聞く画面。
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { Row } from "../../../packages/shared/src/domain";
import {
  BASIS_LABELS, raceLabel, type BoardRace, type FrontDeskBoard, type FrontDeskMessage, type RaceMetrics, type RaceTarget,
} from "../../../packages/shared/src/front-desk";
import "./front-desk.css";

interface DeskView {
  tracks: string[];
  messages: FrontDeskMessage[];
  active_jobs: { job_id: string; kind: "fetch" | "ask"; status: string; target: RaceTarget | null }[];
  fetch_used: number;
  fetch_limit: number;
  board: FrontDeskBoard;
  runner: { online: boolean; last_seen_at: string | null };
}

const QUESTIONS = ["一番自信があるのは？", "一番偏りがあるのは？", "一番混戦なのは？"];
const RACES = Array.from({ length: 12 }, (_, i) => i + 1);
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit" });

function TopRace({ title, hint, race, metric, onOpen }: {
  title: string; hint: string; race: BoardRace | undefined; metric: keyof RaceMetrics; onOpen: (id: string) => void;
}) {
  return (
    <section className="panel fd-top">
      <h2>{title}</h2>
      {race?.metrics && race.basis ? (
        <button type="button" onClick={() => onOpen(race.race_id)}>
          <strong>{raceLabel(race)}</strong>
          <span className="fd-point">{race.metrics[metric].toFixed(1)}<small>点</small></span>
          <span>{clock(race.scheduled_start_at)}発走 {race.ranking.slice(0, 3).map((h) => `${h.horse_number}番${h.horse_name}`).join("、")}</span>
          <small>{BASIS_LABELS[race.basis]}</small>
        </button>
      ) : <p className="fd-muted">点数を出せるレースがまだありません。</p>}
      <small className="fd-muted">{hint}</small>
    </section>
  );
}

export function FrontDeskPanel({ api, onOpenRace }: {
  api: (path: string, body?: unknown) => Promise<Row>;
  onOpenRace: (raceId: string) => void;
}) {
  const [view, setView] = useState<DeskView | null>(null);
  const [text, setText] = useState("");
  const [track, setTrack] = useState("");
  const [numbers, setNumbers] = useState<number[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const apiRef = useRef(api);
  apiRef.current = api;
  const log = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setView((await apiRef.current("/front-desk")) as unknown as DeskView);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "窓口を読み込めません");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const waiting = (view?.active_jobs.length ?? 0) > 0;
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, waiting ? 4000 : 30_000);
    return () => window.clearInterval(timer);
  }, [load, waiting]);
  const count = view?.messages.length ?? 0;
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [count, waiting]);

  async function send(message: string): Promise<boolean> {
    if (!message.trim() || sending) return false;
    setSending(true);
    try {
      setView((await apiRef.current("/front-desk/messages", { text: message.trim() })) as unknown as DeskView);
      setError("");
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "送信できませんでした");
      return false;
    } finally {
      setSending(false);
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send(text).then((ok) => ok && setText(""));
  };
  const request = () => {
    void send(`${track}の${[...numbers].sort((a, b) => a - b).map((n) => `${n}R`).join("、")}を取ってきて`)
      .then((ok) => ok && setNumbers([]));
  };

  const board = view?.board;
  const race = (id: string | undefined) => board?.races.find((r) => r.race_id === id);
  const saved = new Set(board?.races.filter((r) => r.track === track).map((r) => r.race_no));

  return (
    <div className="fd">
      <div className="page-heading">
        <div>
          <p className="eyebrow">FRONT DESK</p>
          <h1>総合窓口</h1>
          <p>足りないレースの取得を頼んだり、本日の取得済みレースについて聞いたりできます。</p>
        </div>
      </div>
      {error && <div className="alert" role="alert">{error}</div>}
      {!view && !error && <p role="status">読み込み中</p>}
      {view && board && (
        <>
          {!view.runner.online && (
            <div className="alert">PCの予想ランナーが動いていません。依頼は受け付けますが、処理はランナーが動いてから始まります。</div>
          )}
          <section className="panel fd-chat">
            <div className="fd-log" ref={log} aria-live="polite">
              {!view.messages.length && <p className="fd-muted">「高知の11Rを取ってきて」「今日一番自信があるレースは？」のように送ってください。</p>}
              {view.messages.map((m) => (
                <div key={m.id} className={`fd-msg ${m.role}${m.tone === "error" ? " error" : ""}`}>
                  <p>{m.text}</p>
                  {(m.race_ids ?? []).some((id) => race(id)) && (
                    <div className="fd-links">
                      {m.race_ids!.map(race).filter((r): r is BoardRace => Boolean(r)).map((r) => (
                        <button key={r.race_id} type="button" onClick={() => onOpenRace(r.race_id)}>{raceLabel(r)}を開く</button>
                      ))}
                    </div>
                  )}
                  <small>{clock(m.created_at)}{m.model ? ` ${m.model}` : ""}</small>
                </div>
              ))}
              {view.active_jobs.map((j) => (
                <p key={j.job_id} className="fd-working" role="status">
                  {j.target ? `${raceLabel(j.target)}を${j.status === "running" ? "取得しています" : "取得する順番を待っています"}` : j.status === "running" ? "回答を作っています" : "回答の順番を待っています"}
                </p>
              ))}
            </div>
            <div className="fd-quick">
              {QUESTIONS.map((q) => <button key={q} type="button" disabled={sending} onClick={() => void send(q)}>{q}</button>)}
            </div>
            <form className="fd-form" onSubmit={submit}>
              <input aria-label="窓口へのメッセージ" placeholder="取得の依頼や質問" value={text} maxLength={500} onChange={(e) => setText(e.target.value)} />
              <button className="primary" disabled={sending || !text.trim()}>送信</button>
            </form>
          </section>

          <div className="fd-tops">
            <TopRace title="一番自信があるレース" hint="1位と2位の点差です。的中率ではありません。" race={race(board.confidence_order[0])} metric="confidence" onOpen={onOpenRace} />
            <TopRace title="一番偏りがあるレース" hint="上位3頭と残りの馬の点差です。小さいほど混戦です。" race={race(board.concentration_order[0])} metric="concentration" onOpen={onOpenRace} />
          </div>

          <section className="panel fd-fetch">
            <h2>レースを選んで取得</h2>
            <label>
              競馬場
              <select value={track} onChange={(e) => { setTrack(e.target.value); setNumbers([]); }}>
                <option value="">選んでください</option>
                {view.tracks.map((t) => <option key={t}>{t}</option>)}
              </select>
            </label>
            <div className="fd-numbers" role="group" aria-label="レース番号">
              {RACES.map((n) => (
                <button key={n} type="button" aria-pressed={numbers.includes(n)} disabled={!track || saved.has(n)}
                  onClick={() => setNumbers((v) => (v.includes(n) ? v.filter((x) => x !== n) : v.length < 6 ? [...v, n] : v))}>
                  {n}R{saved.has(n) ? " 済" : ""}
                </button>
              ))}
            </div>
            <button type="button" className="primary" disabled={!track || !numbers.length || sending} onClick={request}>
              {numbers.length ? `${track}の${numbers.length}レースを取得` : "取得"}
            </button>
            <small className="fd-muted">一度に6レースまで。本日は{view.fetch_used}/{view.fetch_limit}レースを依頼済みです。</small>
          </section>

          <section className="panel">
            <h2>本日の取得済みレース（{board.races.length}）</h2>
            {!board.races.length && <p className="fd-muted">まだありません。</p>}
            <ul className="fd-races">
              {board.races.map((r) => (
                <li key={r.race_id}>
                  <button type="button" onClick={() => onOpenRace(r.race_id)}>
                    <strong>{raceLabel(r)}</strong>
                    <span className="fd-muted">{clock(r.scheduled_start_at)}{r.started ? " 発走済み" : ""}{r.requested ? " 依頼分" : ""}</span>
                    {r.metrics && r.basis
                      ? <span className="fd-values">自信度 {r.metrics.confidence.toFixed(1)} ／ 偏り {r.metrics.concentration.toFixed(1)}</span>
                      : <span className="fd-muted">{r.unavailable_reason}</span>}
                    {r.metrics && r.basis && <small className="fd-muted">{BASIS_LABELS[r.basis]}</small>}
                  </button>
                </li>
              ))}
            </ul>
            {board.draw_bias.map((b) => (
              <p key={b.track} className="fd-muted">{b.track}の本日の枠: 確定{b.settled_races}レースで、3着以内の{b.top3}頭のうち内枠は{b.inner_top3}頭です。</p>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
