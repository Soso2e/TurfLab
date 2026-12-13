import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  evaluateResearch, GROUPS, MAX_RESEARCH_PAYOUT_CHECKS, RESEARCH_DAY_MS, RESEARCH_FILTERS, RESEARCH_PAGE_SIZE, RESEARCH_SORTS, RESEARCH_VERSION,
  researchDates, TICKETS, type Group, type ResearchFilter, type ResearchQuery, type ResearchSort, type StudioDay, type TicketKind,
} from "../../../packages/shared/src/boatrace-research-explorer";
import type { BoatResult } from "../../../packages/shared/src/boatrace";
import { TurfLink } from "./SportNavigation";

const dateLabel = (time: number) => new Date(time).toISOString().slice(0, 10);
const today = () => Date.now() + 9 * 3_600_000;
const pct = (value: number | null) => value === null ? "—" : (value * 100).toFixed(1) + "%";
const pp = (value: number | null) => value === null ? "—" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)} pt`;
const yen = (value: number | null) => value === null ? "—" : `${value.toLocaleString("ja-JP")}円`;
const ticketKeys = Object.keys(TICKETS) as TicketKind[];
const tabs = ["レース条件", "予想方法", "買い方"];
const ranking = { label: "区分順", hitRate: "的中率順", roi: "回収率順", count: "確定数順" } as const;
type Row = ReturnType<typeof evaluateResearch>["rows"][number];

function ResultCard({ row, breakdown = false }: { row: Row; breakdown?: boolean }) {
  return <article className="studio-card">
    {breakdown && <strong>{row.label}</strong>}
    <h4>{row.model} · {TICKETS[row.kind]}</h4>
    <dl className="studio-metrics">
      <div><dt>的中率</dt><dd>{pct(row.hitRate)}</dd></div>
      <div><dt>回収率</dt><dd>{pct(row.roi)}</dd></div>
    </dl>
    <p>{row.hits} / {row.count}R 的中 · 共通予想 {row.comparable} / {row.candidates}R</p>
    <details><summary>精算と予想版</summary>
      <dl className="studio-detail">
        <dt>投入額 / 受取額</dt><dd>{yen(row.stake)} / {yen(row.returned)}</dd>
        <dt>仮想損益</dt><dd>{yen(row.net)}</dd>
        <dt>最大受取1Rを除いた回収率</dt><dd>{pct(row.trimmedRoi)}</dd>
        <dt>未確定 / 不成立等 / 全返還</dt><dd>{row.pending} / {row.excluded} / {row.refunded}R</dd>
        <dt>公式払戻の欠測</dt><dd>{row.missing}R</dd>
        <dt>予想版</dt><dd>{row.versions.join("、") || "—"}</dd>
      </dl>
    </details>
  </article>;
}

export function StudioExplorer({ token }: { token: string }) {
  const [from, setFrom] = useState(() => dateLabel(today() - 6 * RESEARCH_DAY_MS));
  const [to, setTo] = useState(() => dateLabel(today()));
  const [days, setDays] = useState<StudioDay[]>([]);
  const [payouts, setPayouts] = useState<Map<string, NonNullable<BoatResult["researchPayouts"]>>>(new Map());
  const [tab, setTab] = useState(0);
  const [scope, setScope] = useState<ResearchQuery>({ models: ["HydroEns"], kinds: ticketKeys, limit: 2,
    group: "meeting", filters: {}, search: "", sort: "cutoff", offset: 0 });
  const [order, setOrder] = useState<keyof typeof ranking>("label");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, [token]);

  const races = useMemo(() => days.flatMap(day => day.races), [days]);
  const baseEvaluation = useMemo(() => evaluateResearch(races, scope), [races, scope]);
  const evaluation = useMemo(() => payouts.size ? evaluateResearch(races.map(race => {
    const supplement = payouts.get(race.id);
    return race.result && supplement ? { ...race, result: { ...race.result,
      researchPayouts: { ...race.result.researchPayouts, ...supplement } } } : race;
  }), scope) : baseEvaluation, [races, scope, payouts, baseEvaluation]);
  const { availableModels, options, loaded, candidates, rows, contrasts, payoutRaceIds, nextOffset } = evaluation;
  const emptyDays = days.filter(day => !day.races.length).map(day => day.date);
  const configuredFilters = RESEARCH_FILTERS.filter(key => Boolean(scope.filters[key]));
  const breakdown = rows.slice(scope.models.length * scope.kinds.length).sort((a, b) => {
    const byLabel = a.label.localeCompare(b.label, "ja");
    return order === "label" ? byLabel : ((b[order] ?? -Infinity) - (a[order] ?? -Infinity)) || byLabel;
  });

  function update(changes: Partial<ResearchQuery>) {
    setScope(previous => ({ ...previous, offset: 0, ...changes }));
  }

  function changeFilter(key: ResearchFilter, value: string) {
    const filters = { ...scope.filters };
    if (value) filters[key] = value;
    else delete filters[key];
    update({ filters, contrast: scope.contrast === key && !value ? undefined : scope.contrast });
  }

  function handleTabKey(event: KeyboardEvent<HTMLButtonElement>) {
    const next = ({ ArrowLeft: (tab + 2) % 3, ArrowRight: (tab + 1) % 3, Home: 0, End: 2 })[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setTab(next);
    document.getElementById(`studio-tab-${next}`)?.focus();
  }

  async function load(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let dates: string[];
    try { dates = researchDates(from, to); }
    catch (err) { setError((err as Error).message); return; }
    const controller = new AbortController();
    request.current = controller;
    setError("");
    try {
      const data: StudioDay[] = [];
      for (const date of dates) {
        setStatus(`${date} のデータを取得中（${data.length + 1} / ${dates.length}日）`);
        const response = await fetch(`/api/boatrace/research-day?date=${date}&view=studio`, {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        });
        if (!response.ok) throw new Error(`${date} の研究データを取得できません（HTTP ${response.status}）`);
        const day = await response.json() as StudioDay;
        if (day.date !== date || !Array.isArray(day.races)) throw new Error(`${date} の研究データ形式が一致しません`);
        data.push(day);
      }
      if (controller.signal.aborted) return;
      const found = new Set(data.flatMap(day => day.races.flatMap(race => Object.keys(race.predictions))));
      setScope(previous => {
        const retained = previous.models.filter(model => found.has(model));
        return { ...previous, models: retained.length ? retained : [...found].slice(0, 1), filters: {}, contrast: undefined, offset: 0 };
      });
      setDays(data);
      setPayouts(new Map());
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request.current === controller) setStatus("");
    }
  }

  async function readPayouts() {
    const controller = new AbortController();
    request.current = controller;
    setError("");
    const acquired = new Map<string, NonNullable<BoatResult["researchPayouts"]>>();
    try {
      for (const [index, id] of payoutRaceIds.entries()) {
        setStatus(`公式払戻を照合中（${index + 1} / ${payoutRaceIds.length}R）`);
        const response = await fetch(`/api/boatrace/research-payouts/${id}`, {
          headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
        });
        const body = await response.json() as { error?: string; payouts?: BoatResult["researchPayouts"] };
        if (!response.ok) throw new Error(`${id} ${body.error ?? "公式払戻を取得できません"}`);
        if (!body.payouts || !Object.keys(body.payouts).length) throw new Error(`${id} の公式払戻を確認できません`);
        acquired.set(id, body.payouts);
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request.current === controller) {
        setStatus("");
        if (acquired.size) setPayouts(previous => new Map([...previous, ...acquired]));
      }
    }
  }

  const hasResults = days.length > 0 && scope.models.length > 0 && scope.kinds.length > 0;
  const verified = baseEvaluation.payoutRaceIds.filter(id => payouts.has(id));
  const apiQuery = { version: RESEARCH_VERSION, from: days[0]?.date, to: days.at(-1)?.date, ...scope, offset: 0,
    ...(verified.length ? { verifyPayouts: verified.slice(0, MAX_RESEARCH_PAYOUT_CHECKS) } : {}) };

  return <section className="panel studio-explorer">
    <h2>条件別の的中・回収率</h2>
    <div className="studio-tabs" role="tablist" aria-label="研究条件">
      {tabs.map((label, index) => <button key={label} type="button" role="tab" id={`studio-tab-${index}`}
        aria-controls={`studio-panel-${index}`} aria-selected={tab === index} tabIndex={tab === index ? 0 : -1}
        onClick={() => setTab(index)} onKeyDown={handleTabKey}>{label}</button>)}
    </div>
    <div id="studio-panel-0" role="tabpanel" aria-labelledby="studio-tab-0" hidden={tab !== 0}>
      <form className="studio-fields" onSubmit={event => void load(event)}>
        <label>開始日<input type="date" required value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>終了日<input type="date" required value={to} onChange={e => setTo(e.target.value)} /></label>
        <button type="submit" className="primary" disabled={!!status}>レースを読み込む</button>
      </form>
      {days.length > 0 && <>
        <label>レース検索<input type="search" maxLength={80} value={scope.search} placeholder="例　蒲郡 8R"
          onChange={e => update({ search: e.target.value })} /></label>
        <details open><summary>レースを絞り込む</summary>
          <div className="studio-fields">{RESEARCH_FILTERS.map(key => <label key={key}>{GROUPS[key]}
            <select value={scope.filters[key] ?? ""} onChange={e => changeFilter(key, e.target.value)}>
              <option value="">すべて</option>
              {options[key].map(value => <option key={value}>{value}</option>)}
            </select>
          </label>)}</div>
          {configuredFilters.length > 0 && <div className="studio-fields">
            <label>他の値と比較する条件<select value={scope.contrast ?? ""} onChange={e => update({ contrast: (e.target.value || undefined) as ResearchFilter | undefined })}>
              <option value="">指定なし</option>
              {configuredFilters.map(key => <option key={key} value={key}>{GROUPS[key]}</option>)}
            </select></label>
            <button type="button" onClick={() => update({ filters: {}, contrast: undefined, search: "" })}>絞り込みを解除</button>
          </div>}
        </details>
      </>}
    </div>
    <div id="studio-panel-1" role="tabpanel" aria-labelledby="studio-tab-1" hidden={tab !== 1}>
      <p>選んだ全モデルの締切前予想がそろうレースを比較します。</p>
      {availableModels.length === 0 && <p>{days.length ? "締切前に保存された予想がありません。" : "レース条件タブから期間を読み込んでください。"}</p>}
      <div className="studio-checks">{availableModels.map(model => <label key={model}>
        <input type="checkbox" checked={scope.models.includes(model)} onChange={e => update({ models:
          e.target.checked ? [...scope.models, model] : scope.models.filter(item => item !== model) })} />{model}
      </label>)}</div>
    </div>
    <div id="studio-panel-2" role="tabpanel" aria-labelledby="studio-tab-2" hidden={tab !== 2}>
      <div className="studio-checks">{ticketKeys.map(kind => <label key={kind}>
        <input type="checkbox" checked={scope.kinds.includes(kind)} onChange={e => update({ kinds:
          e.target.checked ? [...scope.kinds, kind] : scope.kinds.filter(item => item !== kind) })} />{TICKETS[kind]}
      </label>)}</div>
      <label>元予想の買い目<select value={scope.limit} onChange={e => update({ limit: e.target.value === "1" ? 1 : 2 })}>
        <option value={1}>先頭1点</option><option value={2}>先頭2点まで</option>
      </select></label>
      <p>各100円。2連単は先頭2艇、3連複は3艇の順不同に変換し、重複は1点にまとめます。</p>
    </div>
    {status && <div className="toolbar"><p role="status">{status}</p>
      <button type="button" onClick={() => request.current?.abort()}>中止</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {days.length > 0 && <div className="studio-results">
      <h3>検証結果</h3>
      <p aria-live="polite">{days[0].date} 〜 {days.at(-1)?.date} ／ 対象 {candidates}R（読込 {loaded}R）</p>
      {emptyDays.length > 0 && <details><summary>保存データなし {emptyDays.length}日</summary><p>{emptyDays.join("、")}</p></details>}
      {!candidates && <p>検索条件に一致するレースがありません。</p>}
      {candidates > 0 && !hasResults && <p>予想方法と券種を選ぶと、成績を表示します。</p>}
      {hasResults && candidates > 0 && <>
        <div className="studio-cards">{rows.slice(0, scope.models.length * scope.kinds.length).map(row =>
          <ResultCard key={`${row.model}:${row.kind}`} row={row} />)}</div>
        {payoutRaceIds.length > 0 && <button type="button" disabled={!!status} onClick={() => void readPayouts()}>
          未取得の公式払戻を確認（{payoutRaceIds.length}R）
        </button>}
        <p className="boat-muted">的中率は全返還を除く公式確定分が分母です。回収率には返還を含め、公式払戻が不足すると「—」で表示します。</p>
        {scope.contrast && <section>
          <h3>{GROUPS[scope.contrast]}による成績差</h3>
          <p>「{scope.filters[scope.contrast]}」{candidates}Rと、他の値 {evaluation.referenceCandidates}Rを比較。残りの条件は同じです。値の欠測は比較先から除きます。</p>
          <div className="studio-cards">{contrasts.map(({ selected, reference, hitRateDelta, roiDelta }) =>
            <article className="studio-card" key={`${selected.model}:${selected.kind}`}>
              <h4>{selected.model} · {TICKETS[selected.kind]}</h4>
              <p>的中率 {pct(selected.hitRate)} / {pct(reference.hitRate)}（{pp(hitRateDelta)}）</p>
              <p>回収率 {pct(selected.roi)} / {pct(reference.roi)}（{pp(roiDelta)}）</p>
              <p>的中 / 確定 {selected.hits}/{selected.count}R · {reference.hits}/{reference.count}R</p>
            </article>)}</div>
          <p className="boat-muted">過去データの区分間の差です。別開催でも同じ傾向が出るか確認できます。</p>
        </section>}
        <details><summary>条件別の内訳</summary>
          <div className="studio-fields">
            <label>内訳<select value={scope.group} onChange={e => update({ group: e.target.value as Group })}>
              {Object.entries(GROUPS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <label>成績の並び順<select value={order} onChange={e => setOrder(e.target.value as keyof typeof ranking)}>
              {Object.entries(ranking).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
          </div>
          <div className="studio-cards">{breakdown.map(row => <ResultCard key={JSON.stringify([row.label, row.model, row.kind])} row={row} breakdown />)}</div>
        </details>
        <details><summary>AI用の研究条件</summary>
          <p><code>POST /api/boatrace/research-query</code></p>
          {verified.length > MAX_RESEARCH_PAYOUT_CHECKS && <p>払戻を照合した{verified.length}Rのうち、APIへ渡す条件には先頭{MAX_RESEARCH_PAYOUT_CHECKS}Rを含めます。残りは期間や条件を絞って再実行できます。</p>}
          <textarea aria-label="AI用の研究条件JSON" readOnly rows={8} value={JSON.stringify(apiQuery, null, 2)} />
        </details>
      </>}
      {candidates > 0 && <details><summary>対象レース（{candidates}R）</summary>
        <label>レースの並び順<select value={scope.sort} onChange={e => update({ sort: e.target.value as ResearchSort })}>
          {Object.entries(RESEARCH_SORTS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <ul className="studio-races">{evaluation.races.map(race => <li key={race.id}>
          <TurfLink to={`/boatrace/races/${race.id}`}>{race.groups.date} {race.groups.venue} {race.number}R</TurfLink>
          <span>{race.groups.grade} · {race.groups.weather} · 風速 {race.metrics.wind === null ? "—" : `${race.metrics.wind}m`} · 波高 {race.metrics.wave === null ? "—" : `${race.metrics.wave}cm`}</span>
          <span>級別σ {race.metrics.sigma?.toFixed(3) ?? "—"} · 展示σ {race.metrics.exhibition?.toFixed(3) ?? "—"} · {race.comparable ? "共通予想あり" : "共通予想なし"} · {race.result === "official" ? "公式結果あり" : race.result === "void" ? "不成立" : "結果待ち"}</span>
        </li>)}</ul>
        <div className="toolbar">
          <button type="button" disabled={scope.offset === 0} onClick={() => update({ offset: scope.offset - RESEARCH_PAGE_SIZE })}>前のレース</button>
          <span>{scope.offset + 1}〜{scope.offset + evaluation.races.length} / {candidates}R</span>
          <button type="button" disabled={nextOffset === null} onClick={() => update({ offset: nextOffset ?? 0 })}>次のレース</button>
        </div>
      </details>}
    </div>}
  </section>;
}
