// 出走表。1頭を1行にまとめ、12頭でもスマホの1画面に収める。詳しい内容は馬名を押すと出るシートに置く。
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { obj, rows, type Json, type Row } from "../../../packages/shared/src/domain";
import { BottomSheet } from "./MobileShell";
import { MarkPicker, markTone } from "./MarkPicker";
import { sec } from "./PastRuns";
import { HorseNo, Mark, ProbBar } from "./RaceUi";

export interface JockeyRate {
  rank: number;
  mark: string;
  rateLabel: string;
  top3Rate: number;
  starts: number;
  atTrack: boolean;
}
type View = "win" | "runs" | "jockey";
const VIEWS: [View, string][] = [["win", "勝率"], ["runs", "近走"], ["jockey", "騎手"]];
const pct1 = (v: Json | undefined) => (typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "—");
const nameOf = (e: Row) => String(obj(e.horse ?? {}).horse_name ?? "馬名未確認");
const jockeyOf = (e: Row) => String(obj(e.jockey ?? {}).jockey_name ?? "騎手未確認");
const jockeyKeyOf = (e: Row) =>
  String(e.jockey_id ?? obj(e.jockey ?? {}).jockey_name ?? e.horse_number ?? "");

export function RaceTable({
  api, raceId, entries, evaluations, aiRanks, jockeyRates, externalMarks,
  horseMarks, jockeyMarks, onHorseMark, onJockeyMark, research, profiles, onOpenRuns, onOpenBook,
}: {
  api: (path: string) => Promise<Row>;
  raceId: string;
  entries: Row[];
  evaluations: Row[];
  aiRanks: Map<number, number>;
  jockeyRates: Map<number, JockeyRate>;
  externalMarks: Map<number, { mark: string; count: number }[]>;
  horseMarks: Record<string, string>;
  jockeyMarks: Record<string, string>;
  onHorseMark: (horseNo: string, mark: string) => void;
  onJockeyMark: (jockeyKey: string, mark: string) => void;
  research?: Row;
  profiles: Row[];
  onOpenRuns: (horseId: string) => void;
  onOpenBook: (horseId: string) => void;
}) {
  const [view, setView] = useState<View>("win");
  const [selected, setSelected] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ raceId: string; horses: Row[] } | null>(null);
  const [runsError, setRunsError] = useState("");
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => {
    let live = true;
    setRunsError("");
    apiRef.current(`/races/${encodeURIComponent(raceId)}/runs`)
      .then((d) => { if (live) setSaved({ raceId, horses: rows(d.horses ?? []) }); })
      .catch((e: unknown) => { if (live) setRunsError(e instanceof Error ? e.message : "近走を読み込めません"); });
    return () => { live = false; };
  }, [raceId]);

  const sorted = [...entries].sort((a, b) => Number(a.horse_number) - Number(b.horse_number));
  const fieldSize = entries.length;
  const observedOf = (e: Row) => rows(research?.horses ?? []).find((h) => Number(h.horse_number) === Number(e.horse_number));
  const runsOf = (e: Row): Row[] => {
    const stored = saved?.raceId === raceId ? rows(saved.horses.find((h) => h.horse_id === e.horse_id)?.runs ?? []) : [];
    return (stored.length ? stored : rows(observedOf(e)?.recent_runs ?? [])).slice(0, 5);
  };
  const evaluationOf = (e: Row) => evaluations.find((v) => v.entry_id === e.entry_id);
  const bestWin = Math.max(0, ...evaluations.map((v) => Number(v.win_probability) || 0));
  const horse = selected === null ? undefined : entries.find((e) => String(e.entry_id) === selected);

  return (
    <section className="race-table" data-view={view} style={{ "--rows": Math.max(1, fieldSize) } as CSSProperties} aria-label="出走表">
      <div className="rt-head">
        <span className="rt-no">番</span>
        <span className="rt-mark">自分</span>
        <span className="rt-name">{view === "runs" ? "近走は左が新しい順" : "馬名・騎手"}</span>
        <span className="rt-views" role="group" aria-label="右側に出す数字">
          {VIEWS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}>{label}</button>
          ))}
        </span>
        <span className="rt-wide-labels" aria-hidden="true"><span>AIの印・勝率</span><span>近走（左が新しい）</span><span>騎手の3着以内率</span></span>
      </div>
      {runsError && <p className="rt-note" role="status">近走を読み込めません：{runsError}</p>}
      {sorted.map((e) => {
        const no = Number(e.horse_number);
        const mine = horseMarks[String(e.horse_number ?? "")] ?? "";
        const evaluation = evaluationOf(e);
        const rank = aiRanks.get(no);
        const jockey = jockeyRates.get(no);
        const runs = runsOf(e);
        const win = evaluation?.win_probability;
        const active = e.status === "active";
        return (
          <div key={String(e.entry_id)} className={`rt-row lane-${markTone(mine)}${active ? "" : " is-out"}`}>
            <span className="rt-no"><HorseNo n={e.horse_number} fieldSize={fieldSize} /></span>
            <span className="rt-mark">
              <MarkPicker
                value={mine}
                target={`${String(e.horse_number ?? "")} ${nameOf(e)}`}
                ariaLabel={`${String(e.horse_number ?? "")}番 ${nameOf(e)}の印を選ぶ`}
                onChange={(next) => onHorseMark(String(e.horse_number ?? ""), next)}
              />
            </span>
            <button type="button" className="rt-main" aria-label={`${nameOf(e)}の詳細`} onClick={() => setSelected(String(e.entry_id))}>
              <span className="rt-name">
                <strong>{nameOf(e)}</strong>
                <small>{jockeyOf(e)}{e.carried_weight_kg != null ? ` ${String(e.carried_weight_kg)}kg` : ""}{active ? "" : ` ${String(e.status)}`}</small>
              </span>
              <span className="rt-metric rt-win">
                {rank !== undefined && rank <= 5 ? <Mark rank={rank} /> : <span className="mark" />}
                <span className="rt-rate">
                  <b>{pct1(win)}</b>
                  <i><i style={{ width: `${typeof win === "number" && bestWin > 0 ? Math.min(100, (win / bestWin) * 100) : 0}%` }} /></i>
                </span>
              </span>
              <span className="rt-metric rt-runs">
                {[0, 1, 2, 3, 4].map((i) => {
                  const finish = runs[i]?.finish;
                  return <span key={i} className={typeof finish === "number" && finish <= 3 ? `top-${finish}` : undefined}>{typeof finish === "number" ? finish : runs[i] ? "?" : "—"}</span>;
                })}
              </span>
              <span className="rt-metric rt-jockey">
                <b>{jockey ? `${Math.round(jockey.top3Rate * 100)}%` : "—"}</b>
                <small>{jockey ? `${jockey.atTrack ? "同場" : "通算"}${jockey.starts}戦` : "標本なし"}</small>
              </span>
            </button>
          </div>
        );
      })}
      {horse && (
        <BottomSheet
          title={<><HorseNo n={horse.horse_number} fieldSize={fieldSize} /> {nameOf(horse)}</>}
          onClose={() => setSelected(null)}
        >
          <HorseSheet
            entry={horse}
            evaluation={evaluationOf(horse)}
            rank={aiRanks.get(Number(horse.horse_number))}
            jockey={jockeyRates.get(Number(horse.horse_number))}
            external={externalMarks.get(Number(horse.horse_number)) ?? []}
            runs={runsOf(horse)}
            observed={observedOf(horse)}
            profile={profiles.find((p) => p.horse_id === horse.horse_id)}
            jockeyMark={jockeyMarks[jockeyKeyOf(horse)] ?? ""}
            onJockeyMark={(next) => onJockeyMark(jockeyKeyOf(horse), next)}
            onOpenRuns={() => { setSelected(null); onOpenRuns(String(horse.horse_id)); }}
            onOpenBook={() => { setSelected(null); onOpenBook(String(horse.horse_id)); }}
          />
        </BottomSheet>
      )}
    </section>
  );
}

function HorseSheet({ entry, evaluation, rank, jockey, external, runs, observed, profile, jockeyMark, onJockeyMark, onOpenRuns, onOpenBook }: {
  entry: Row;
  evaluation?: Row;
  rank?: number;
  jockey?: JockeyRate;
  external: { mark: string; count: number }[];
  runs: Row[];
  observed?: Row;
  profile?: Row;
  jockeyMark: string;
  onJockeyMark: (next: string) => void;
  onOpenRuns: () => void;
  onOpenBook: () => void;
}) {
  const rationale = obj(evaluation?.evidence_json ?? {}).rationale;
  return (
    <div className="horse-sheet">
      <div className="hs-jockey">
        <span>
          騎手 <strong>{jockeyOf(entry)}</strong>
          <small>{jockey ? `${jockey.rateLabel}${jockey.mark ? `・騎手の自動印 ${jockey.mark}` : ""}` : "騎手の成績は未取得です"}</small>
        </span>
        <MarkPicker value={jockeyMark} onChange={onJockeyMark} target={`騎手 ${jockeyOf(entry)}`} ariaLabel={`騎手 ${jockeyOf(entry)}の印を選ぶ`} />
      </div>
      <dl className="hs-facts">
        <div><dt>AIの印</dt><dd>{rank === undefined ? "—" : <>{rank <= 5 && <Mark rank={rank} />} {rank}位</>}</dd></div>
        <div><dt>他サイトの印</dt><dd>{external.length ? external.map((m) => `${m.mark}${m.count > 1 ? `×${m.count}` : ""}`).join(" ") : "—"}</dd></div>
        <div><dt>斤量</dt><dd>{entry.carried_weight_kg != null ? `${String(entry.carried_weight_kg)}kg` : "—"}</dd></div>
        <div><dt>位置取り</dt><dd>{String(evaluation?.expected_position ?? obj(profile?.features_json ?? {}).early_position_group ?? "—")}</dd></div>
      </dl>
      {evaluation && <div className="hs-probs">
        <label>勝率<ProbBar value={evaluation.win_probability} /></label>
        <label>複勝圏<ProbBar value={evaluation.top3_probability} tone="top3" /></label>
      </div>}
      {typeof rationale === "string" && rationale && <p className="hs-note">{rationale}</p>}
      <h3>近5走</h3>
      {!runs.length && <p className="hs-note">保存された近走はありません。0走という意味ではありません。</p>}
      {runs.map((r, i) => (
        <div className="hs-run" key={i}>
          <b>{typeof r.finish === "number" ? `${r.finish}着` : "—"}</b>
          <span>
            {String(r.track ?? "場不明")} {String(r.surface ?? "")}{r.distance_m != null ? `${String(r.distance_m)}m` : ""} {String(r.going ?? "")}
            <small>{String(r.date_jst ?? "日付不明")}{Array.isArray(r.corners) && r.corners.length ? `・通過 ${r.corners.join("-")}` : ""}{r.margin ? `・着差 ${String(r.margin)}` : ""}</small>
          </span>
          <span className="hs-time">{sec(r.finish_time_s)}<small>上がり {sec(r.last_3f_s)}</small></span>
        </div>
      ))}
      {observed?.jockey_observation && <p className="hs-note">{String(observed.jockey_observation)}</p>}
      {rows(observed?.jockey_notes ?? []).map((note, i) => (
        <p className="hs-note" key={i}>{String(note.note)} {note.source_url && <a href={String(note.source_url)} target="_blank" rel="noreferrer">騎手の出典</a>}</p>
      ))}
      <div className="hs-actions">
        <button type="button" onClick={onOpenRuns}>過去走の詳しい表</button>
        <button type="button" onClick={onOpenBook}>馬図鑑で見る</button>
      </div>
    </div>
  );
}
