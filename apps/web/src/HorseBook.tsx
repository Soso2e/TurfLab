// 馬図鑑: 保存した全馬の一覧と、1頭ごとの「どんな馬か」・条件別成績・自分のメモ。
// 特徴は保存済みの過去走の件数から述べるだけで、予想の点数には使わない。
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { Json, Row } from "../../../packages/shared/src/domain";
import { IconChevronLeft } from "./Icons";
import { RunTable } from "./PastRuns";

type Api = (path: string, body?: unknown) => Promise<Row>;
const o = (v: unknown): Row => (v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {});
const a = (v: unknown): Row[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Row[]) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const pct = (v: unknown) => (typeof v === "number" ? `${Math.round(v * 100)}%` : "—");
const message = (e: unknown) => (e instanceof Error ? e.message : "読み込めません");
const jstDay = (v: unknown) => new Date(Date.parse(String(v)) + 9 * 3600_000).toISOString().slice(0, 10);
const time = (v: unknown) => {
  const t = Number(v);
  const m = Math.floor(t / 60);
  return m ? `${m}:${(t - m * 60).toFixed(1).padStart(4, "0")}` : t.toFixed(1);
};
/** ひらがな入力でもカタカナの馬名に当たるようにする。 */
const searchKey = (v: unknown) =>
  String(v ?? "").normalize("NFKC").toLowerCase().replace(/[\u3041-\u3096]/gu, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
const PRESET_TAGS = ["注目", "次走狙い", "見送り", "不利あり", "道悪向き", "距離延長向き"];
const PAGE = 60;

const recordText = (r: Row) => [r.wins, r.seconds, r.thirds, r.others].map((v) => String(v ?? 0)).join("-");

function Finishes({ list }: { list: Json | undefined }) {
  const values = Array.isArray(list) ? list : [];
  if (!values.length) return <span className="st-missing">着順なし</span>;
  return (
    <span className="hb-finishes" aria-label={`近走の着順（左が最新）${values.join("、")}`}>
      {values.map((v, i) => <i key={i} className={Number(v) <= 3 ? `top${String(v)}` : ""}>{String(v)}</i>)}
    </span>
  );
}

const TraitList = ({ traits }: { traits: Row[] }) => (
  <ul className="hb-traits">
    {traits.map((t) => (
      <li key={`${String(t.kind)}-${String(t.text)}`} className={`hb-${String(t.kind)}`}>
        <b>{String(t.text)}</b>
        <small>{String(t.basis)}{Number(t.n) < 10 ? "・標本少" : ""}</small>
      </li>
    ))}
  </ul>
);

const FILTERS = [["all", "すべて"], ["next", "出走予定"], ["noted", "メモあり"]] as const;
const SORTS = [["last", "最近走った順"], ["runs", "保存走数"], ["top3", "3着内率（3走以上）"], ["name", "馬名"]] as const;
type Filter = (typeof FILTERS)[number][0];
type Sort = (typeof SORTS)[number][0];

function sortValue(h: Row, sort: Sort): number {
  const r = o(h.record);
  if (sort === "runs") return Number(h.runs_stored ?? 0);
  return Number(r.starts ?? 0) >= 3 ? Number(r.top3_rate ?? 0) : -1;
}

function HorseList({ api, onOpen, view, setView }: {
  api: Api; onOpen: (id: string) => void; view: ListView; setView: (v: ListView) => void;
}) {
  const [data, setData] = useState<Row | null>(null);
  const [error, setError] = useState("");
  const { query, filter, sort, tag, shown } = view;
  const change = (v: Partial<ListView>) => setView({ ...view, shown: PAGE, ...v });
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => {
    let live = true;
    apiRef.current("/horse-book").then((d) => live && setData(d)).catch((e: unknown) => live && setError(message(e)));
    return () => { live = false; };
  }, []);
  const horses = useMemo(() => a(data?.horses), [data]);
  const tags = useMemo(() => [...new Set(horses.flatMap((h) => strs(h.tags)))].sort((x, y) => x.localeCompare(y, "ja")), [horses]);
  const list = useMemo(() => {
    const q = searchKey(query).trim();
    return horses
      .filter((h) => (!q || searchKey(h.horse_name).includes(q)) &&
        (filter === "all" || (filter === "next" ? h.next != null : Number(h.note_count) > 0)) &&
        (!tag || strs(h.tags).includes(tag)))
      .sort((x, y) => {
        const byName = String(x.horse_name).localeCompare(String(y.horse_name), "ja");
        if (sort === "name") return byName;
        if (sort === "last") return String(y.last_run ?? "").localeCompare(String(x.last_run ?? "")) || byName;
        return sortValue(y, sort) - sortValue(x, sort) || byName;
      });
  }, [horses, query, filter, sort, tag]);

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow">HORSE BOOK</p>
          <h1>馬図鑑</h1>
          <p>TurfLabに保存した馬の特徴と、自分のメモ。レースを取り込むたびに増える。</p>
        </div>
      </div>
      <div className="hb-controls">
        <input type="search" aria-label="馬名で検索" placeholder="馬名で検索" value={query} onChange={(e) => change({ query: e.target.value })} />
        <select aria-label="並び順" value={sort} onChange={(e) => change({ sort: e.target.value as Sort })}>
          {SORTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <div className="hb-chips" role="group" aria-label="絞り込み">
          {FILTERS.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={filter === id} className={`st-race${filter === id ? " active" : ""}`} onClick={() => change({ filter: id })}>{label}</button>
          ))}
          {tags.map((t) => (
            <button key={t} type="button" aria-pressed={tag === t} className={`st-race${tag === t ? " active" : ""}`} onClick={() => change({ tag: tag === t ? null : t })}>#{t}</button>
          ))}
        </div>
      </div>
      {error && <div className="alert">{error}</div>}
      {!data && !error && <p className="st-sub">読み込み中…</p>}
      {data && <p className="st-sub">{list.length.toLocaleString()}頭{list.length !== horses.length ? `（全${horses.length.toLocaleString()}頭）` : ""} · 成績は 1着-2着-3着-4着以下、着順は左が最新</p>}
      {data && !list.length && (
        <p className="st-missing-line">{horses.length ? "条件に合う馬がいません。" : "まだ馬が保存されていません。レースを取り込むと、出走馬がここに並びます。"}</p>
      )}
      <div className="hb-list">
        {list.slice(0, shown).map((h) => {
          const next = o(h.next);
          return (
            <button key={String(h.horse_id)} type="button" className="hb-card" onClick={() => onOpen(String(h.horse_id))}>
              <span className="hb-card-head">
                <b>{String(h.horse_name)}</b>
                {h.style ? <span className="st-chip">{String(h.style)}</span> : null}
                {strs(h.tags).map((t) => <span key={t} className="hb-tag">#{t}</span>)}
              </span>
              <span className="hb-card-line">
                <span>{Number(o(h.record).starts) ? recordText(o(h.record)) : "成績なし"}</span>
                <Finishes list={h.finishes} />
                <small>{h.last_run ? `前走 ${String(h.last_run)} ${String(h.last_track ?? "")}` : "過去走なし"}</small>
              </span>
              {a(h.traits).filter((t) => t.kind !== "style").slice(0, 2).map((t) => (
                <span key={String(t.text)} className="hb-card-trait">{String(t.text)}<small>{String(t.basis)}</small></span>
              ))}
              {h.next ? <span className="hb-next">出走予定 {String(next.date)} {String(next.track ?? "")}{String(next.race_no)}R {String(next.horse_number)}番</span> : null}
              {h.latest_note ? <span className="hb-card-note">メモ: {String(h.latest_note)}</span> : null}
            </button>
          );
        })}
      </div>
      {list.length > shown && <button type="button" className="hb-more" onClick={() => setView({ ...view, shown: shown + PAGE })}>さらに表示（残り{(list.length - shown).toLocaleString()}頭）</button>}
    </>
  );
}

function Notes({ api, horseId, notes, reload }: { api: Api; horseId: string; notes: Row[]; reload: () => Promise<void> }) {
  const [body, setBody] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/horse-book/${encodeURIComponent(horseId)}/notes`;
  const pending = [...new Set([...tags, custom.trim()].filter(Boolean))];
  async function run(work: () => Promise<unknown>, done?: () => void) {
    setBusy(true);
    setError("");
    try {
      await work();
      done?.();
      await reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  function save(e: FormEvent) {
    e.preventDefault();
    void run(() => api(path, { body, tags: pending }), () => { setBody(""); setTags([]); setCustom(""); });
  }
  return (
    <section className="panel st-panel">
      <h3>自分のメモ</h3>
      <form className="hb-note-form" onSubmit={save}>
        <textarea aria-label="メモ" rows={3} maxLength={500} value={body} onChange={(e) => setBody(e.target.value)} placeholder="例: 出遅れたが最後は伸びた。距離が延びれば見直す" />
        <div className="hb-chips">
          {PRESET_TAGS.map((t) => (
            <button key={t} type="button" aria-pressed={tags.includes(t)} className={`st-race${tags.includes(t) ? " active" : ""}`}
              onClick={() => setTags(tags.includes(t) ? tags.filter((x) => x !== t) : [...tags, t])}>#{t}</button>
          ))}
        </div>
        <div className="hb-note-actions">
          <input aria-label="自由なタグ" maxLength={12} value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="自由なタグ" />
          <button type="submit" className="primary" disabled={busy || (!body.trim() && !pending.length)}>保存</button>
        </div>
      </form>
      {error && <div className="alert">{error}</div>}
      {notes.map((x) => (
        <article key={String(x.note_id)} className="hb-note">
          <small>{jstDay(x.noted_at)}</small>
          <div>
            {x.body ? <p>{String(x.body)}</p> : null}
            {strs(x.tags).map((t) => <span key={t} className="hb-tag">#{t}</span>)}
          </div>
          <button type="button" className="link-button" disabled={busy} onClick={() => void run(() => api(`${path}/withdraw`, { note_id: x.note_id }))}>取り消す</button>
        </article>
      ))}
      <p className="st-sub">メモは自分のTurfLabに保存し、AIの予想には渡しません。</p>
    </section>
  );
}

function Conditions({ groups }: { groups: Row[] }) {
  return (
    <div className="st-two">
      {groups.map((g) => (
        <div key={String(g.key)}>
          <h4>{String(g.label)}</h4>
          <div className="st-tally hb-tally">
            {a(g.rows).slice(0, 8).map((r) => (
              <div key={String(r.label)}>
                <span>{String(r.label)}</span>
                <span className="st-bar" aria-hidden="true"><i style={{ width: `${Number(r.top3_rate ?? 0) * 100}%` }} /></span>
                <span><b>{pct(r.top3_rate)}</b> <small>{String(r.top3)}/{String(r.starts)}</small></span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function HorseEntry({ api, horseId, onBack, onOpenRace }: { api: Api; horseId: string; onBack: () => void; onOpenRace: (id: string) => void }) {
  const [data, setData] = useState<Row | null>(null);
  const [error, setError] = useState("");
  const apiRef = useRef(api);
  apiRef.current = api;
  const current = useRef(horseId);
  current.current = horseId;
  const load = useRef(async () => {
    const id = current.current;
    const d = await apiRef.current(`/horse-book/${encodeURIComponent(id)}`);
    if (current.current === id) setData(d);
  });
  useEffect(() => {
    setData(null);
    setError("");
    load.current().catch((e: unknown) => setError(message(e)));
  }, [horseId]);
  const horse = o(data?.horse);
  const p = o(data?.profile);
  const record = o(p.record);
  const weight = o(p.body_weight);
  const next = a(data?.next);
  const traits = a(p.traits);
  return (
    <>
      <button type="button" className="link-button hb-back" onClick={onBack}><IconChevronLeft size={14} /> 一覧へ戻る</button>
      {error && <div className="alert">{error}</div>}
      {!data && !error && <p className="st-sub">読み込み中…</p>}
      {data && (
        <div className="st-body">
          <div className="hb-title">
            <h1>{String(horse.horse_name)}</h1>
            <span>{[horse.sex, horse.birth_date ? `${String(horse.birth_date)}生` : null].filter(Boolean).map(String).join(" · ")}</span>
            {strs(data.tags).map((t) => <span key={t} className="hb-tag">#{t}</span>)}
          </div>
          {next.map((r) => (
            <button key={String(r.race_id)} type="button" className="hb-next-link" onClick={() => onOpenRace(String(r.race_id))}>
              出走予定 {String(r.date)} {String(r.track ?? "")}{String(r.race_no)}R {String(r.surface ?? "")}{r.distance_m ? `${String(r.distance_m)}m` : ""} {String(r.horse_number)}番
            </button>
          ))}
          <section className="panel st-panel">
            <h3>どんな馬か</h3>
            {traits.length
              ? <TraitList traits={traits} />
              : <p className="st-missing-line">はっきりした特徴はまだ言えません。同じ条件とそれ以外で3走ずつたまると表示します。</p>}
            <dl className="hb-facts">
              <div><dt>成績</dt><dd>{Number(record.starts) ? recordText(record) : "—"}<small>3着内 {pct(record.top3_rate)}</small></dd></div>
              <div><dt>近走</dt><dd><Finishes list={p.finishes} /></dd></div>
              <div><dt>保存した走</dt><dd>{String(p.runs_stored)}走<small>{p.first_run ? `${String(p.first_run)}から` : ""}</small></dd></div>
              <div><dt>馬体重</dt><dd>{weight.n ? <>{String(weight.latest_kg)}kg<small>{String(weight.min_kg)}〜{String(weight.max_kg)}kg</small></> : "—"}</dd></div>
            </dl>
            {Number(record.unknown_finish) + Number(data.unplaced_runs) > 0 && (
              <p className="st-sub">
                {Number(record.unknown_finish) ? `着順が無い${String(record.unknown_finish)}走は成績に含めていません。` : ""}
                {Number(data.unplaced_runs) ? `日付・競馬場・レース番号のどれかが無い${String(data.unplaced_runs)}走は特徴の集計に含めていません。` : ""}
              </p>
            )}
          </section>
          <Notes key={horseId} api={api} horseId={horseId} notes={a(data.notes)} reload={() => load.current()} />
          <section className="panel st-panel">
            <h3>条件別の3着内率</h3>
            {a(p.conditions).length ? <Conditions groups={a(p.conditions)} /> : <p className="st-missing-line">着順のある過去走がまだありません。</p>}
          </section>
          {a(p.best_times).length > 0 && (
            <section className="panel st-panel">
              <h3>コース別の最高タイム</h3>
              <div className="st-table-wrap">
                <table className="st-table">
                  <thead><tr><th>コース</th><th>時計</th><th>馬場</th><th>着順</th><th>日付</th></tr></thead>
                  <tbody>{a(p.best_times).map((r) => (
                    <tr key={String(r.course)}><td>{String(r.course)}</td><td><b>{time(r.time_s)}</b></td><td>{String(r.going ?? "—")}</td><td>{r.finish == null ? "—" : `${String(r.finish)}着`}</td><td>{String(r.date)}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            </section>
          )}
          {a(data.analyses).length > 0 && (
            <section className="panel st-panel">
              <h3>レース後の分析</h3>
              {a(data.analyses).map((x, i) => (
                <p key={i} className="hb-analysis"><small>{String(x.date ?? "")} {String(x.track ?? "")}{x.race_no != null ? `${String(x.race_no)}R` : ""}</small> {String(x.summary)}</p>
              ))}
            </section>
          )}
          <section className="panel st-panel">
            <h3>過去走</h3>
            <RunTable runs={a(data.runs)} />
          </section>
        </div>
      )}
    </>
  );
}

type ListView = { query: string; filter: Filter; sort: Sort; tag: string | null; shown: number };

export function HorseBook({ api, horseId, onHorseChange, onOpenRace }: {
  api: Api;
  horseId: string | null;
  onHorseChange: (id: string | null) => void;
  onOpenRace: (id: string) => void;
}) {
  // Kept here so that coming back from a horse returns to the same list.
  const [view, setView] = useState<ListView>({ query: "", filter: "all", sort: "last", tag: null, shown: PAGE });
  const scroll = useRef(0);
  useEffect(() => { window.scrollTo(0, horseId ? 0 : scroll.current); }, [horseId]);
  return (
    <div className="st-page hb-page">
      {horseId
        ? <HorseEntry api={api} horseId={horseId} onBack={() => onHorseChange(null)} onOpenRace={onOpenRace} />
        : <HorseList api={api} view={view} setView={setView} onOpen={(id) => { scroll.current = window.scrollY; onHorseChange(id); }} />}
    </div>
  );
}
