import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  compareResearch, GROUPS, researchRaces, TICKETS, type Group, type ResearchDay, type TicketKind,
} from "../../../packages/shared/src/boatrace-research-explorer";
import type { BoatResult } from "../../../packages/shared/src/boatrace";

const DAY = 86_400_000;
const dateLabel = (time: number) => new Date(time).toISOString().slice(0, 10);
const today = () => Date.now() + 9 * 3_600_000;
const pct = (value: number | null) => value === null ? "—" : (value * 100).toFixed(1) + "%";
const groupKeys = Object.keys(GROUPS) as Group[];
const ticketKeys = Object.keys(TICKETS) as TicketKind[];
const filterKeys = ["venue", "grade", "weather", "wind", "wave", "sigma", "exhibition"] as const;
type Filter = typeof filterKeys[number];

export function StudioExplorer({ token }: { token: string }) {
  const [from, setFrom] = useState(() => dateLabel(today() - 6 * DAY));
  const [to, setTo] = useState(() => dateLabel(today()));
  const [days, setDays] = useState<ResearchDay[]>([]);
  const [models, setModels] = useState(["HydroEns"]);
  const [kinds, setKinds] = useState<TicketKind[]>(ticketKeys);
  const [limit, setLimit] = useState(2);
  const [group, setGroup] = useState<Group>("meeting");
  const [filters, setFilters] = useState<Partial<Record<Filter, string>>>({});
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [token]);

  const races = useMemo(() => researchRaces(days), [days]);
  const availableModels = useMemo(() => [...new Set(races.flatMap(race => Object.keys(race.predictions)))].sort(), [races]);
  const activeModels = models.filter(model => availableModels.includes(model));
  const filtered = races.filter(race => filterKeys.every(key => !filters[key] || filters[key] === race.groups[key]));
  const rows = activeModels.length && kinds.length && days.length ? compareResearch(filtered, activeModels, kinds, limit, group) : [];
  const historical = filtered.filter(race => activeModels.length > 0 && activeModels.every(model => race.predictions[model]?.tickets.length)
    && race.result?.status === "official" && !race.result.special &&
    kinds.some(kind => kind !== "trifecta" && !race.result?.researchPayouts?.[kind]));

  async function load(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const start = Date.parse(from), end = Date.parse(to);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start >= 31 * DAY) {
      setError("期間は31日以内で指定してください。");
      return;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setDays([]);
    try {
      const data: ResearchDay[] = [];
      for (let time = start; time <= end; time += DAY) {
        const date = dateLabel(time);
        setStatus(date + " のデータを取得中");
        const response = await fetch("/api/boatrace/research-day?date=" + date, {
          headers: { Authorization: "Bearer " + token }, signal: controller.signal,
        });
        if (!response.ok) throw new Error(date + " の研究データを取得できません（HTTP " + response.status + "）");
        const day = await response.json() as ResearchDay;
        if (day.date !== date || !Array.isArray(day.records) || !Array.isArray(day.shadowPredictions) ||
          !Array.isArray(day.observations) || !day.grades) throw new Error(date + " の研究データ形式が一致しません");
        data.push(day);
      }
      if (controller.signal.aborted) return;
      const found = new Set(researchRaces(data).flatMap(race => Object.keys(race.predictions)));
      setModels(previous => {
        const retained = previous.filter(model => found.has(model));
        return retained.length ? retained : [...found].slice(0, 1);
      });
      setDays(data);
      setFilters({});
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted) setStatus("");
    }
  }

  async function readPayouts() {
    const controller = new AbortController();
    request.current = controller;
    setError("");
    const acquired = new Map<string, BoatResult["researchPayouts"]>();
    try {
      for (const [index, race] of historical.entries()) {
        setStatus(`公式払戻を確認中（${index + 1} / ${historical.length}R）`);
        const response = await fetch("/api/boatrace/research-payouts/" + race.id, {
          headers: { Authorization: "Bearer " + token }, signal: controller.signal,
        });
        if (!response.ok) {
          const body = await response.json() as { error?: string };
          throw new Error(race.id + " " + (body.error ?? "公式払戻を取得できません"));
        }
        const body = await response.json() as { payouts: BoatResult["researchPayouts"] };
        acquired.set(race.id, body.payouts);
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request.current === controller) {
        setStatus("");
        setDays(previous => previous.map(day => ({ ...day, records: day.records.map(race => {
          const payouts = acquired.get(race.id);
          return race.result && payouts ? { ...race, result: { ...race.result,
            researchPayouts: { ...race.result.researchPayouts, ...payouts } } } : race;
        }) })));
      }
    }
  }

  return <section className="panel">
    <h2>条件別の的中・回収率</h2>
    <form onSubmit={event => void load(event)}>
      <fieldset><legend>1. レースを選ぶ</legend>
        <div className="toolbar">
          <label>開始日<input type="date" required value={from} onChange={e => setFrom(e.target.value)} /></label>
          <label>終了日<input type="date" required value={to} onChange={e => setTo(e.target.value)} /></label>
          <button type="submit" className="primary" disabled={!!status}>レースを読み込む</button>
        </div>
        {days.length > 0 && <div className="toolbar">{filterKeys.map(key => <label key={key}>{GROUPS[key]}
          <select value={filters[key] ?? ""} onChange={e => setFilters(previous => ({ ...previous, [key]: e.target.value }))}>
            <option value="">すべて</option>
            {[...new Set(races.map(race => race.groups[key]))].sort().map(value => <option key={value}>{value}</option>)}
          </select>
        </label>)}
          <label>内訳<select value={group} onChange={e => setGroup(e.target.value as Group)}>
            {groupKeys.map(key => <option key={key} value={key}>{GROUPS[key]}</option>)}
          </select></label>
        </div>}
      </fieldset>
    </form>
    {status && <div className="toolbar"><p role="status">{status}</p>
      <button type="button" onClick={() => { request.current?.abort(); setStatus(""); }}>中止</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {days.length > 0 && <>
      <p>{days[0].date} 〜 {days.at(-1)?.date} ／ 対象 {filtered.length}R（読込 {races.length}R）</p>
      <fieldset><legend>2. 予想方法を選ぶ</legend>
        {availableModels.length === 0 && <p>締切前に保存された予想がありません。</p>}
        {availableModels.map(model => <label key={model} className="boat-toggle-check">
          <input type="checkbox" checked={models.includes(model)} onChange={e => {
            const checked = e.target.checked;
            setModels(previous => checked ? [...previous, model] : previous.filter(item => item !== model));
          }} />{model}
        </label>)}
      </fieldset>
      <fieldset><legend>3. 買い方を選ぶ</legend>
        {ticketKeys.map(kind => <label key={kind} className="boat-toggle-check">
          <input type="checkbox" checked={kinds.includes(kind)} onChange={e => {
            const checked = e.target.checked;
            setKinds(previous => checked ? [...previous, kind] : previous.filter(item => item !== kind));
          }} />{TICKETS[kind]}
        </label>)}
        <label>元予想の買い目<select value={limit} onChange={e => setLimit(Number(e.target.value))}>
          <option value={1}>先頭1点</option><option value={2}>先頭2点まで</option>
        </select></label>
        <p>各100円。2連単は先頭2艇、3連複は3艇の順不同に変換し、重複した買い目は1点にまとめます。</p>
        {historical.length > 0 && <button type="button" disabled={!!status} onClick={() => void readPayouts()}>
          未取得の公式払戻を読み込む（{historical.length}R）
        </button>}
      </fieldset>
      {rows.length > 0 && <>
        <p>比較するすべてのモデルに締切前予想があるレースを集計。的中率は全返還を除く確定分が分母です。券種別の公式払戻が不足する行は回収率が「—」になります。</p>
        <div style={{ overflowX: "auto" }}><table><thead><tr>
          {["区分", "予想・版", "券種", "対象", "比較可能", "的中 / 確定", "的中率", "払戻欠測", "未確定 / 除外", "投入額", "回収率", "最大受取1R除外"].map(label =>
            <th scope="col" key={label}>{label}</th>)}
        </tr></thead><tbody>{rows.map(row => <tr key={JSON.stringify([row.label, row.model, row.kind])}>
          <th scope="row">{row.label}</th><td>{row.model}{row.versions.length > 0 && <small> ({row.versions.join(", ")})</small>}</td>
          <td>{TICKETS[row.kind]}</td><td>{row.candidates}</td><td>{row.comparable}</td><td>{row.hits} / {row.count}</td>
          <td>{pct(row.hitRate)}</td><td>{row.missing}</td><td>{row.pending} / {row.excluded}</td><td>{row.stake.toLocaleString("ja-JP")}円</td>
          <td>{pct(row.roi)}</td><td>{pct(row.trimmedRoi)}</td>
        </tr>)}</tbody></table></div>
      </>}
    </>}
  </section>;
}
