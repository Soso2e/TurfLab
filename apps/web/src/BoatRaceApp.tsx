import { lazy, Suspense, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  type BoatRecord, type Lane, type Ticket, type settleBoatRace, type summarizeBoatRaces,
} from "../../../packages/shared/src/boatrace";
import {
  SIGMA_CLASS_LABEL, type B11Summary, type B11ResearchRecord, type CourseGateEvaluation, type SigmaClass,
} from "../../../packages/shared/src/boatrace-b11";
import { type ExhibitionTendency } from "../../../packages/shared/src/boatrace-b13-v2";
import { HYDROENS_SELECTION_REASONS, type HydroEnsSelection } from "../../../packages/shared/src/hydroens-selection";
import { IconCalendar, IconChart, IconRace, IconTable, IconZap } from "./Icons";
import { RubberDock, type RubberDockItem } from "./RubberDock";
import { SportSwitch, TurfLink, navigateTo } from "./SportNavigation";
import { BoatRaceAiPanel } from "./BoatRaceAiPanel";
const ResearchStudio = lazy(() => import("./ResearchStudio").then(module => ({ default: module.ResearchStudio })));
const BoatChallenge = lazy(() => import("./BoatChallenge").then(module => ({ default: module.BoatChallenge })));
const PracticePortal = lazy(() => import("./PracticePortal").then(module => ({ default: module.PracticePortal })));
import {
  filterAndSortBoatRaces,
  formatJstTime,
  groupBoatRacesByHour,
  groupBoatRacesByVenue,
  summarizeTimeBands,
  summarizeVenues,
  type BoatRaceFilter,
  type BoatRaceSigmaFilter,
  type BoatRaceSort,
  type BoatRaceTimeBand,
  type BoatRaceViewMode,
} from "./boatrace-schedule";

const BASE = "/boatrace";
const today = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
const money = (amount: number) => `${amount.toLocaleString("ja-JP")}円`;
const signedMoney = (amount: number) => `${amount > 0 ? "+" : ""}${amount.toLocaleString("ja-JP")}円`;
const netClass = (amount: number) => (amount > 0 ? "pos" : amount < 0 ? "neg" : "");
const percent = (amount: number | null) => amount === null ? "—" : `${(amount * 100).toFixed(1)}%`;
const jst = (value: string | null) => value ? new Date(value).toLocaleTimeString("ja-JP", {
  timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false,
}) : "時刻未取得";
const labels = { adjusted: "展示F補正あり", control: "展示F補正なし" };

interface ResearchBrief {
  sigma: number | null;
  mean: number | null;
  sigmaClass: SigmaClass | null;
  missingBoats: number[];
  b11: string[] | string;
  courseGate?: CourseGateEvaluation;
  actualOrder?: string | null;
  actualChanged?: boolean | null;
}
const sigmaText = (sigma: number | null) => sigma === null ? "未判定" : sigma.toFixed(2);
function courseGateSummary(gate?: CourseGateEvaluation, actualOrder?: string | null, actualChanged?: boolean | null) {
  if (!gate) return null;
  const timingLabel = gate.timing === "pre-cutoff" ? "締切前" : gate.timing === "post-cutoff" ? "締切後" : "時点不明";
  const exLabel = gate.status === "allowed"
    ? `展示${gate.exhibitionOrder}（ゲート通過・${timingLabel}）`
    : gate.status === "skip"
      ? `展示${gate.exhibitionOrder}（進入変更見送り・${timingLabel}）`
      : `展示進入${gate.reason === "invalid" ? "不正" : "未取得"}（保留）`;
  const actual = actualOrder ?? gate.actualOrder;
  const changed = actualChanged ?? gate.actualChanged;
  if (!actual) return exLabel;
  return `${exLabel} ／ 本番${actual}${changed ? "（進入差あり）" : ""}`;
}
function b11BriefText(b11: ResearchBrief["b11"]) {
  if (Array.isArray(b11)) return b11.length ? `仮想 ${b11.join("・")}` : "";
  if (b11 === "skip") return "B11見送り";
  if (b11 === "unjudged") return "B11未判定";
  return "";
}
function ResearchLine({ research }: { research: ResearchBrief }) {
  const gateText = courseGateSummary(research.courseGate, research.actualOrder, research.actualChanged);
  const modelText = b11BriefText(research.b11);
  return <p className="boat-muted boat-research-line">
    研究用 σ {research.sigma === null ? `未判定（${research.missingBoats.map((b) => b + "号艇").join("・")}の級別欠損）` : sigmaText(research.sigma)}
    {research.mean !== null && <> ／ 級別平均 {research.mean.toFixed(2)}</>}
    {research.sigmaClass && <> ／ {SIGMA_CLASS_LABEL[research.sigmaClass]}</>}
    {gateText && <> ／ {gateText}</>}
    {modelText && <> ／ {modelText}</>}
    <small>（購入推奨ではありません）</small>
  </p>;
}

interface RaceSummary {
  research?: ResearchBrief;
  exhibitionTendency?: ExhibitionTendency;
  id: string;
  venueName: string;
  number: number;
  cutoff: string | null;
  issue: string | null;
  state: "scheduled" | "pending" | "settled" | "result_only" | "missing" | "void";
  tickets: Ticket[];
  net: number | null;
  top3?: number[];
  exhibitionFlying?: number[];
}
type RaceDetail = {
  research?: B11ResearchRecord;
  exhibitionTendency?: ExhibitionTendency;
  shadowPrediction?: {
    frozenAt: string;
    hasPreCutoffExhibition: boolean;
    selection?: { score: number; tier: "high" | "medium" | "low"; recommended: boolean; reasons: string[] };
    hydroEnsSelection?: HydroEnsSelection;
    predictions: {
      HydroEns?: { tickets: string[]; top5: { combination: string; probability: number }[] };
      Hydro?: { tickets: string[]; top5: { combination: string; probability: number }[] };
      B13v3Ex?: { tickets: string[]; top5: { combination: string; probability: number }[] };
      B13v2Pre?: { tickets: string[]; top5: { combination: string; probability: number }[] };
      B13v4?: { tickets: string[]; top5: { combination: string; probability: number }[] };
      B13Ens?: { tickets: string[]; top5: { combination: string; probability: number }[] };
    };
  };
  race: BoatRecord;
  funded: boolean;
  settlements: Record<Lane, ReturnType<typeof settleBoatRace>>;
  revisions: NonNullable<BoatRecord["result"]>[];
};
type CollectorStatus = {
  purchasesPaused?: boolean;
  enabled: boolean;
  lastRun: string | null;
  issue: string | null;
  bankroll: { initial: number; balance: number; stake: number; payout: number; refund: number; pending: number };
};
type Day = { date: string; races: number; purchased: number; settled: number; results?: number };
type ResearchPage = {
  date: string; from: string; forward: B11Summary; reconstructed: B11Summary;
  races: { id: string; venueName: string; number: number; cutoff: string | null; kind: string; resulted: boolean;
    actualOrder?: string | null; actualChanged?: boolean | null;
    evaluation: B11ResearchRecord["evaluation"] }[];
};
type Data = { races: RaceSummary[] } | RaceDetail | ResearchPage |
  (ReturnType<typeof summarizeBoatRaces> & { from: string }) | { days: Day[] };

class SessionExpired extends Error {}

async function api<T>(path: string, token: string, method = "GET", signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api" + BASE + path, {
    method, signal, headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) throw new SessionExpired("本人用接続キーを確認してください");
  const body = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? "競艇データを読み込めません");
  return body as T;
}

function BoatNo({ n }: { n: number }) {
  return <span className={`boat-no boat-${n}`}>{n}</span>;
}

function TicketList({ tickets }: { tickets: Ticket[] }) {
  return <ul className="boat-tickets">{tickets.map(({ combination, odds }) => (
    <li key={combination}><strong>{combination}</strong><span>{odds.toFixed(1)}倍</span></li>
  ))}</ul>;
}

function RaceCard({ race }: { race: RaceSummary }) {
  const state = { scheduled: "締切前", pending: "未精算", settled: "精算済", result_only: "結果済", missing: "購入記録なし", void: "中止・不成立" }[race.state];
  return <TurfLink to={`${BASE}/races/${race.id}`} className="boat-race-row boat-race-card-link">
    <div className="boat-race-time">
      <span>{jst(race.cutoff)}</span>
      <small>締切</small>
    </div>
    <div className="boat-race-main">
      <div className="boat-race-head">
        <span className="boat-race-link">
          <strong>{race.venueName} {race.number}R</strong>
        </span>
        <span className="boat-state" data-state={race.state}>{state}</span>
      </div>
      {race.research && <ResearchLine research={race.research} />}
      {race.exhibitionTendency && race.exhibitionTendency.scenario !== "unavailable" && (
        <p className="boat-muted">
          展示傾向：<strong>{race.exhibitionTendency.label}</strong>
          {race.exhibitionTendency.highlights.length > 0 && `（${race.exhibitionTendency.highlights.slice(0, 2).join("・")}）`}
        </p>
      )}
      {race.tickets.length > 0 && <TicketList tickets={race.tickets} />}
      {(race.net !== null || race.top3?.length || race.exhibitionFlying?.length || race.issue) && (
        <p className="boat-muted">
          {race.net !== null && <>損益 <strong className={netClass(race.net)}>{signedMoney(race.net)}</strong></>}
          {race.top3?.length ? <>{race.net !== null ? " ／ " : ""}着順 {race.top3.join("-")}</> : null}
          {race.exhibitionFlying?.length ? <> ／ 展示F {race.exhibitionFlying.join("・")}</> : null}
          {(race.net !== null || race.top3?.length) && race.issue && " ／ "}
          {race.issue}
        </p>
      )}
      <span className="boat-detail-hint">レース詳細を見る →</span>
    </div>
  </TurfLink>;
}

function RacePage({ detail, token, onRefresh }: { detail: RaceDetail; token: string; onRefresh: () => void }) {
  const { race, settlements, revisions } = detail;
  const { freeze, result } = race;
  const entries = freeze?.entries ?? race.entries;
  return <>
    <div className="detail-sticky-bar boat-sticky-bar">
      <TurfLink to={`${BASE}/races/${race.date}`} className="boat-back-link">← {race.date} のレース</TurfLink>
      <div className="detail-sticky-title">
        <strong>{race.venueName} {race.number}R</strong>
        <span className="badge">{jst(freeze?.cutoff ?? race.cutoff)} 締切</span>
      </div>
    </div>
    <div className="page-heading">
      <div>
        <p className="eyebrow">{race.date.replaceAll("-", ".")} · {race.venueName}</p>
        <h1>{race.venueName} {race.number}R</h1>
        <p className="boat-muted">{race.date}・{jst(freeze?.cutoff ?? race.cutoff)} 締切</p>
      </div>
    </div>
    <section className="panel">
      <div className="section-heading">
        <h2>出走・スタート展示</h2>
        <span>{entries.length}艇</span>
      </div>
      <div className="boat-table"><table>
        <thead><tr><th>艇・選手</th><th>級別</th><th>補正後</th><th>展示<br />進入・ST・タイム・チルト</th><th>本番<br />進入・着</th></tr></thead>
        <tbody>{entries.map((entry) => {
          const frozen = freeze?.entries.find((item) => item.boat === entry.boat);
          const shown = race.exhibition?.entries.find((item) => item.boat === entry.boat);
          const exCourse = frozen?.exhibitionCourse ?? shown?.course ?? null;
          const exST = frozen?.exhibitionST ?? shown?.st ?? null;
          const exSeconds = frozen?.exhibitionSeconds ?? race.exhibition?.times?.[entry.boat] ?? null;
          const exTilt = frozen?.exhibitionTilt ?? race.exhibition?.tilts?.[entry.boat] ?? null;
          const actual = result?.courses.find((item) => item.boat === entry.boat);
          const finish = result?.finishes.find((item) => item.boat === entry.boat);
          return <tr key={entry.boat}>
            <th scope="row"><span className="boat-entry-name"><BoatNo n={entry.boat} /><span>{entry.name || "未取得"}</span></span></th>
            <td>{entry.grade_original ?? "—"}</td><td>{frozen?.grade_adjusted ?? "—"}</td>
            <td className="num">
              {exCourse ?? "—"} / {exST || "—"} / {exSeconds?.toFixed(2) ?? "—"} / {exTilt !== null ? (exTilt > 0 ? `+${exTilt.toFixed(1)}` : exTilt.toFixed(1)) : "—"}
            </td>
            <td className="num">{actual?.course ?? "—"} / {finish?.position ?? "—"}</td>
          </tr>;
        })}</tbody>
      </table></div>
      {freeze?.entries.some((entry) => entry.exhibitionF === null) && <p className="boat-muted boat-note">展示F未取得の艇は級別補正なし。</p>}
    </section>
    <BoatRaceAiPanel raceId={race.id} token={token} onPredicted={onRefresh} />
    {detail.shadowPrediction?.hydroEnsSelection && (
      <p className="boat-muted">
        HydroEnsの検証用選別：{detail.shadowPrediction.hydroEnsSelection.selected ? "購入候補" : "見送り"}
        （{HYDROENS_SELECTION_REASONS[detail.shadowPrediction.hydroEnsSelection.reason]}）
      </p>
    )}
    {detail.exhibitionTendency && detail.exhibitionTendency.scenario !== "unavailable" && <section className="panel">
      <div className="section-heading">
        <h2>展示傾向・展開予想</h2>
        <span>{detail.exhibitionTendency.label}</span>
      </div>
      <p>{detail.exhibitionTendency.summary}</p>
      {detail.exhibitionTendency.highlights.length > 0 && (
        <p className="boat-muted">注目シグナル：{detail.exhibitionTendency.highlights.join(" ／ ")}</p>
      )}
      {detail.shadowPrediction?.predictions.HydroEns && (
        <p className="boat-muted">
          HydroEns（メイン・アンサンブル）：
          {detail.shadowPrediction.predictions.HydroEns.top5.slice(0, 3)
            .map((p) => `${p.combination} (${(p.probability * 100).toFixed(1)}%)`).join("・")}
        </p>
      )}
      {detail.shadowPrediction?.selection && (
        <p className="boat-muted">
          従来の適性判定（Hydroの確率）：{detail.shadowPrediction.selection.recommended ? "購入推奨" : "見送り"}
        </p>
      )}
      {detail.shadowPrediction?.predictions.Hydro && (
        <p className="boat-muted">
          Hydro（ガッツ・相対ST・{jst(detail.shadowPrediction.frozenAt)}凍結）：
          {detail.shadowPrediction.predictions.Hydro.top5.slice(0, 3)
            .map((p) => `${p.combination} (${(p.probability * 100).toFixed(1)}%)`).join("・")}
        </p>
      )}
      {detail.shadowPrediction?.predictions.B13v3Ex && (
        <p className="boat-muted">
          B13v3Ex（展示傾向モデル・{jst(detail.shadowPrediction.frozenAt)}凍結）：
          {detail.shadowPrediction.predictions.B13v3Ex.top5.slice(0, 3)
            .map((p) => `${p.combination} (${(p.probability * 100).toFixed(1)}%)`).join("・")}
        </p>
      )}
      {!detail.shadowPrediction?.predictions.HydroEns && detail.shadowPrediction?.predictions.B13Ens && (
        <p className="boat-muted">
          B13Ens（旧アンサンブル・推奨{detail.shadowPrediction.selection?.recommended ? "購入" : "見送り"}
          {detail.shadowPrediction.selection?.reasons.length ? `／${detail.shadowPrediction.selection.reasons.join("・")}` : ""}）：
          {detail.shadowPrediction.predictions.B13Ens.top5.slice(0, 3)
            .map((p) => `${p.combination} (${(p.probability * 100).toFixed(1)}%)`).join("・")}
        </p>
      )}
    </section>}
    {detail.research && <section className="panel">
      <div className="section-heading">
        <h2>級別ばらつき（研究用）</h2>
        <span>{detail.research.kind === "forward" ? "発走前に凍結" : "再構成（事後計算）"}</span>
      </div>
      <ResearchLine research={{ ...detail.research.evaluation.features, sigmaClass: detail.research.evaluation.sigmaClass,
        b11: "", courseGate: detail.research.evaluation.courseGate }} />
      <p className="boat-muted">B11（研究モデル・正式予想ではない）：{(() => {
        const b11 = detail.research.evaluation.b11;
        const gate = detail.research.evaluation.courseGate;
        const base = b11.status === "bet" ? `仮想 ${b11.tickets.join("・")}` : b11.status === "skip" ? `見送り（${b11.reason}）` : "未判定（級別欠損）";
        const gateNote = !gate ? "" : gate.status === "allowed" ? " ／ 進入ゲート通過（123456）"
          : gate.status === "skip" ? ` ／ 進入ゲート見送り（${gate.exhibitionOrder}）` : " ／ 進入ゲート保留（欠損・不正）";
        return base + gateNote;
      })()}</p>
    </section>}
    {freeze ? <>
      <section className="panel">
        <div className="section-heading">
          <h2>凍結オッズ</h2>
          <span>{jst(freeze.frozenAt)} 凍結</span>
        </div>
        <p className="boat-muted">2連単 {jst(freeze.updatedAt.exacta)} 更新・3連単 {jst(freeze.updatedAt.trifecta)} 更新</p>
        <h3>2連単 1号艇 → 2着候補5組</h3>
        <TicketList tickets={freeze.exacta} />
      </section>
      <div className="boat-grid">{(["adjusted", "control"] as const).map((lane) => {
        const plan = freeze.plans[lane];
        const settlement = settlements[lane];
        return <section className="panel" key={lane}>
          <div className="section-heading">
            <h2>{labels[lane]}{detail.funded && (lane === "adjusted" ? "・仮想購入" : "・比較用")}</h2>
            <span>1着 1号艇 · 2着 {plan.second}号艇</span>
          </div>
          <h3>3連単 2点 × 各100円</h3>
          <TicketList tickets={plan.tickets} />
          <details className="boat-details"><summary>3連単 候補4組</summary><TicketList tickets={plan.candidates} /></details>
          {settlement ? <div className="boat-settlement">
            <p>購入 {money(settlement.stake)}・払戻 {money(settlement.payout)}・返還 {money(settlement.refund)}</p>
            <p><strong>損益 <span className={netClass(settlement.net)}>{signedMoney(settlement.net)}</span></strong></p>
            <ul className="boat-plain-list">{settlement.lines.map((line) => <li key={line.combination}>
              {line.combination} ／ 払戻 {money(line.payout)}・返還 {money(line.refund)}
              {line.special > 0 && `・特払 ${money(line.special)}`}
            </li>)}</ul>
          </div> : <p className="boat-muted">{race.issue ?? "公式払戻の取得後に自動精算します。"}</p>}
        </section>;
      })}</div>
    </> : <p role="status" className="panel boat-status-note">{race.issue ?? (race.cutoff && Date.parse(race.cutoff) <= Date.now()
      ? "このレースの購入記録はありません。" : "締切前の買い目はまだ凍結されていません。")}</p>}
    {result && <section className="panel">
      <div className="section-heading">
        <h2>公式結果</h2>
        <span>{result.status === "void" ? "不成立" : "確定"}</span>
      </div>
      {result.status === "void" ? <p>3連単 中止・不成立</p> : result.special ? <p>3連単 特払 {money(result.special.per100)}</p> :
        <ul className="boat-plain-list">{Object.entries(result.payouts).map(([ticket, payout]) => <li key={ticket}><strong>{ticket}</strong> ／ {money(payout)}</li>)}</ul>}
      <p className="boat-muted">返還艇 {result.refundBoats.length ? result.refundBoats.join("・") + "号艇" : "なし"}</p>
      {revisions.length > 1 && <details className="boat-details"><summary>公式結果の訂正履歴</summary><ul className="boat-plain-list">
        {revisions.map((revision) => <li key={revision.evidence.fetchedAt}>
          {new Date(revision.evidence.fetchedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })} ／ {revision.status === "void" ? "中止・不成立" :
            revision.special ? `特払 ${money(revision.special.per100)}` :
              Object.entries(revision.payouts).map(([ticket, payout]) => `${ticket} ${money(payout)}`).join("・")}
        </li>)}
      </ul></details>}
    </section>}
    <section className="panel">
      <div className="section-heading">
        <h2>公式出典</h2>
        <span>boatrace.jp</span>
      </div>
      <ul className="boat-plain-list">{([
        ["開催番組", freeze?.program ?? race.program], ["2連単", freeze?.evidence.exacta],
        ["3連単", freeze?.evidence.trifecta], ["直前情報", freeze?.evidence.exhibition ?? race.exhibition?.evidence], ["結果", result?.evidence],
      ] as const).filter(([, evidence]) => evidence).map(([label, evidence]) => <li key={label}>
        <a href={evidence!.url} target="_blank" rel="noreferrer">{label}</a> ・ {jst(evidence!.fetchedAt)} JST取得
      </li>)}</ul>
    </section>
  </>;
}

type Stats = ReturnType<typeof summarizeBoatRaces> & { from: string };
type Pair = Stats["totals"];
function Compare({ title, rows }: { title: string; rows: ({ label: string } & Pair)[] }) {
  return <section className="panel">
    <div className="section-heading">
      <h2>{title}</h2>
      <span>{rows.length}件</span>
    </div>
    {rows.length ? <div className="boat-table"><table>
      <thead><tr><th scope="col">対象</th><th scope="col">件数</th><th scope="col">F補正あり<br />回収率・損益</th><th scope="col">F補正なし<br />回収率・損益</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={row.label}><th scope="row">{row.label}</th><td className="num">{row.adjusted.count}</td>
        <td className="num">{percent(row.adjusted.roi)}・<span className={netClass(row.adjusted.net)}>{signedMoney(row.adjusted.net)}</span></td>
        <td className="num">{percent(row.control.roi)}・<span className={netClass(row.control.net)}>{signedMoney(row.control.net)}</span></td></tr>)}</tbody>
    </table></div> : <p className="boat-muted">精算された比較データがありません。</p>}
  </section>;
}

function StatsPage({ stats }: { stats: Stats }) {
  const observed = stats.observedFirstBoat;
  return <>
    <div className="page-heading">
      <div>
        <p className="eyebrow">PERFORMANCE ANALYTICS</p>
        <h1>競艇の統計</h1>
        <p>{stats.from}以降の記録。回収率は払戻・返還込み。的中率は全額返還のレースを除いて集計。</p>
      </div>
    </div>
    <div className="day-summary">
      <div>
        <span>対象レース</span>
        <strong>{stats.scheduled}<small>R</small></strong>
      </div>
      <div>
        <span>仮想購入</span>
        <strong>{stats.purchased}<small>R</small></strong>
      </div>
      <div>
        <span>比較精算</span>
        <strong>{stats.settled}<small>R</small></strong>
      </div>
      <div>
        <span>1号艇1着率</span>
        <strong>{percent(observed.races ? observed.wins / observed.races : null)}</strong>
        <small>{observed.wins}/{observed.races}R</small>
      </div>
    </div>
    <div className="boat-grid">{(["adjusted", "control"] as const).map((lane) => {
      const data = stats.totals[lane];
      return <section className="panel" key={lane}>
        <div className="section-heading">
          <h2>{labels[lane]}</h2>
          <span>{lane === "adjusted" ? "運用戦略" : "比較基準"}</span>
        </div>
        <dl className="boat-metrics">
          <div><dt>回収率</dt><dd>{percent(data.roi)}</dd></div>
          <div><dt>的中率</dt><dd>{percent(data.hitRate)} <small>({data.hits}/{data.eligible})</small></dd></div>
          <div><dt>損益</dt><dd className={netClass(data.net)}>{signedMoney(data.net)}</dd></div>
          <div><dt>購入／払戻／返還</dt><dd>{money(data.stake)} ／ {money(data.payout)} ／ {money(data.refund)}</dd></div>
          <div><dt>最大ドローダウン</dt><dd>{money(data.drawdown)}</dd></div>
        </dl>
      </section>;
    })}</div>
    <section className="panel">
      <div className="section-heading">
        <h2>検証件数</h2>
        <span>マイルストーン</span>
      </div>
      <ul className="boat-plain-list">{stats.milestones.map((m) => (
        <li key={m.target}><strong>{m.count} / {m.target}R</strong>
          {m.totals && ` ／ 回収率 補正あり ${percent(m.totals.adjusted.roi)}・なし ${percent(m.totals.control.roi)}`}
        </li>
      ))}</ul>
    </section>
    <p className="boat-muted"><TurfLink to={`${BASE}/research`}>B11×級別ばらつきの研究画面（仮想評価）→</TurfLink></p>
    <Compare title="場別" rows={stats.venues} />
    <Compare title="日別推移" rows={[...stats.days].reverse()} />
  </>;
}

const CAP_LABEL: Record<string, string> = {
  "le0.2": "σ≦0.2", "le0.3": "σ≦0.3", "le0.4": "σ≦0.4", "le0.5": "σ≦0.5", "le0.6": "σ≦0.6", control: "制限なし(control)",
};
type B11Stats = B11Summary["byCap"][number]["stats"];
function StatsRows({ rows }: { rows: { label: string; stats: B11Stats }[] }) {
  return <div className="boat-table"><table>
    <thead><tr><th scope="col">条件</th><th scope="col">対象</th><th scope="col">適用/モデル見送り/閾値外/欠損</th>
      <th scope="col">進入見送り/保留</th><th scope="col">精算/未確定/除外</th><th scope="col">的中</th><th scope="col">投入・払戻・返還</th>
      <th scope="col">純損益・回収率</th><th scope="col">最大連敗</th></tr></thead>
    <tbody>{rows.map(({ label, stats: s }) => <tr key={label}>
      <th scope="row">{label}</th><td className="num">{s.targets}</td>
      <td className="num">{s.applied}/{s.modelSkip}/{s.outside}/{s.unjudged}</td>
      <td className="num">{s.gateSkip ?? 0}/{s.gatePending ?? 0}</td>
      <td className="num">{s.settled}/{s.pending}/{s.excluded}</td>
      <td className="num">{s.hits}/{s.settled}（{percent(s.hitRate)}）</td>
      <td className="num">{money(s.stake)}・{money(s.payout)}・{money(s.refund)}</td>
      <td className="num"><span className={netClass(s.net)}>{signedMoney(s.net)}</span>・{percent(s.roi)}</td>
      <td className="num">{s.maxLosingStreak}</td>
    </tr>)}</tbody>
  </table></div>;
}

function ResearchView({ data }: { data: ResearchPage }) {
  const [classFilter, setClassFilter] = useState("all");
  const [gateFilter, setGateFilter] = useState("all");
  const [order, setOrder] = useState("sigma");
  const [count, setCount] = useState(24);
  const [mode, setMode] = useState<"forward" | "reconstructed">("forward");
  const [gateMode, setGateMode] = useState<"withCourseGate" | "noGate">("withCourseGate");
  const summary = data[mode];
  const group = gateMode === "withCourseGate" && summary.withCourseGate ? summary.withCourseGate : summary;
  const control = group.byCap.find((c) => c.key === "control")!.stats;
  const reasons = Object.entries(group.byCap.reduce<Record<string, number>>((acc, c) => {
    for (const [k, v] of Object.entries(c.stats.excludedReasons)) acc[k] = Math.max(acc[k] ?? 0, v);
    return acc;
  }, {}));
  const races = data.races
    .filter((race) => classFilter === "all" ? true :
      classFilter === "missing" ? race.evaluation.sigmaClass === null : race.evaluation.sigmaClass === classFilter)
    .filter((race) => gateFilter === "all" ? true : (race.evaluation.courseGate?.status ?? "pending") === gateFilter)
    .sort((a, b) => {
      const sa = a.evaluation.features.sigma, sb = b.evaluation.features.sigma;
      const bySigma = sa === null || sb === null ? Number(sa === null) - Number(sb === null) : sa - sb;
      return order === "sigma" ? bySigma || a.id.localeCompare(b.id) : (a.cutoff ?? "").localeCompare(b.cutoff ?? "") || a.id.localeCompare(b.id);
    });
  return <>
    <div className="page-heading">
      <div>
        <p className="eyebrow">RESEARCH ONLY</p>
        <h1>B11×級別ばらつき×進入ゲート（研究）</h1>
        <p>実購入ではなく、各100円相当の仮想評価。購入推奨ではありません。v1・既存の仮想購入台帳とは別集計です。</p>
      </div>
    </div>
    <section className="panel">
      <div className="section-heading"><h2>研究統計</h2><span>{summary.total}R（{data.from}以降）</span></div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginBottom: 12 }}>
        <label className="boat-venue-filter"><span>区分</span>
          <select value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
            <option value="forward">前向き（発走前に凍結）</option><option value="reconstructed">過去再構成（事後計算）</option>
          </select>
        </label>
        <label className="boat-venue-filter"><span>進入ゲート</span>
          <select value={gateMode} onChange={(event) => setGateMode(event.target.value as typeof gateMode)}>
            <option value="withCourseGate">展示123456のみ対象</option><option value="noGate">ゲートなし（対照）</option>
          </select>
        </label>
      </div>
      <p className="boat-muted">
        {mode === "forward" ? "次回稼働以降に発走前へ凍結した特徴量・判定を、公式結果確定後に評価。" : "保存済み番組・展示から後で計算した再構成。発走前凍結ではないため、前向き評価と混ぜません。"}
        {gateMode === "withCourseGate" ? " 展示進入123456のみ対象（変更は見送り、欠損は保留）。本番進入変更は事後に通常収支から除外しません。" : " 進入順ゲートなしの対照集計。"}
        分母は「対象」。閾値間は同一レースを含む重複標本で独立ではありません。
        {control.actualChangedInApplied > 0 && ` 制限なし適用うち本番進入変化 ${control.actualChangedInApplied}件（除外せず集計）。`}
        {control.smallSample && " 精算件数が少なく、結果は偶然に左右されます。"}
        {control.topPayoutShare !== null && control.topPayoutShare >= 0.5 && ` 制限なしでは最大払戻が総払戻の${percent(control.topPayoutShare)}を占めます。`}
        {reasons.length > 0 && ` 除外理由：${reasons.map(([k, v]) => `${k} ${v}件`).join("、")}。`}
      </p>
      <h3>標準偏差の上限別</h3>
      <StatsRows rows={group.byCap.map((c) => ({ label: CAP_LABEL[c.key], stats: c.stats }))} />
      <h3>分類別（小 σ≦0.5 ／ 普通 0.5＜σ＜1 ／ 大 σ≧1）</h3>
      <StatsRows rows={group.byClass.map((c) => ({ label: SIGMA_CLASS_LABEL[c.sigmaClass], stats: c.stats }))} />
      <details className="boat-details"><summary>日別内訳（制限なし）</summary>
        <ul className="boat-plain-list">{control.days.map((day) => <li key={day.date}>
          {day.date} ／ 適用 {day.applied}・精算 {day.settled}・的中 {day.hits} ／ 純損益 <span className={netClass(day.net)}>{signedMoney(day.net)}</span>
        </li>)}</ul>
      </details>
    </section>
    <section className="panel">
      <div className="section-heading"><h2>{data.date} のレース</h2><span>{races.length}R</span></div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginBottom: 12 }}>
        <label className="boat-venue-filter"><span>分類</span>
          <select value={classFilter} onChange={(event) => { setClassFilter(event.target.value); setCount(24); }}>
            <option value="all">すべて</option><option value="small">小</option><option value="normal">普通</option>
            <option value="large">大</option><option value="missing">未判定（欠損）</option>
          </select>
        </label>
        <label className="boat-venue-filter"><span>進入ゲート</span>
          <select value={gateFilter} onChange={(event) => { setGateFilter(event.target.value); setCount(24); }}>
            <option value="all">すべて</option><option value="allowed">123456対象</option>
            <option value="skip">進入変更見送り</option><option value="pending">欠損保留</option>
          </select>
        </label>
        <label className="boat-venue-filter"><span>並び順</span>
          <select value={order} onChange={(event) => setOrder(event.target.value)}>
            <option value="sigma">σ昇順</option><option value="time">締切順</option>
          </select>
        </label>
      </div>
      <div className="boat-race-list">{races.slice(0, count).map((race) => <article className="boat-race-row" key={race.id}>
        <div className="boat-race-time"><span>{jst(race.cutoff)}</span><small>締切</small></div>
        <div className="boat-race-main">
          <div className="boat-race-head">
            <TurfLink to={`${BASE}/races/${race.id}`} className="boat-race-link"><strong>{race.venueName} {race.number}R</strong></TurfLink>
            <span className="boat-state" data-state="scheduled">{race.kind === "forward" ? "凍結済" : "再構成"}</span>
          </div>
          <ResearchLine research={{
            ...race.evaluation.features, sigmaClass: race.evaluation.sigmaClass,
            b11: race.evaluation.b11.status === "bet" ? race.evaluation.b11.tickets : race.evaluation.b11.status,
            courseGate: race.evaluation.courseGate, actualOrder: race.actualOrder, actualChanged: race.actualChanged,
          }} />
        </div>
      </article>)}</div>
      {races.length > count && <button type="button" className="secondary" onClick={() => setCount((n) => n + 24)}>さらに表示（残り {races.length - count}R）</button>}
    </section>
  </>;
}

export function BoatRaceApp({ pathname }: { pathname: string }) {
  const [token, setToken] = useState(() => localStorage.getItem("turflab-token") ?? "");
  const [input, setInput] = useState("");
  const [loginError, setLoginError] = useState("");
  const [status, setStatus] = useState<CollectorStatus>();
  const [controlError, setControlError] = useState("");
  const [syncNotice, setSyncNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [venue, setVenue] = useState("");
  const [viewMode, setViewMode] = useState<BoatRaceViewMode>("venue");
  const [timeBand, setTimeBand] = useState<BoatRaceTimeBand>("all");
  const [hideFinished, setHideFinished] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [raceFilter, setRaceFilter] = useState<BoatRaceFilter>("all");
  const [raceSort, setRaceSort] = useState<BoatRaceSort>("time");
  const [sigmaFilter, setSigmaFilter] = useState<BoatRaceSigmaFilter>("all");
  const [visibleCount, setVisibleCount] = useState(24);
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; data?: Data; error?: string }>();
  const path = pathname.slice(BASE.length).replace(/\/$/, "") || "/";
  const day = path.match(/^\/races\/(\d{4}-\d{2}-\d{2})$/)?.[1] ?? today();
  // 競艇ダッシュボードの一覧・収集状態を使わない画面
  const isToolPage = path === "/studio" || path === "/practice" || path === "/challenge";
  const isRaceList = path === "/" || path === "/races" || /^\/races\/\d{4}-\d{2}-\d{2}$/.test(path);
  function changeDay(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
    setVenue(""); setTimeBand("all"); setHideFinished(false);
    setRaceFilter("all"); setSigmaFilter("all"); setVisibleCount(24);
    setCollapsedGroups({}); setSyncNotice("");
    navigateTo(`${BASE}/races/${value}`);
  }
  function stepDay(offset: number) {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    changeDay(date.toISOString().slice(0, 10));
  }
  const endpoint = path === "/research" ? `/research?date=${day}` : path === "/" || path === "/races" || /^\/races\/\d{4}-\d{2}-\d{2}$/.test(path)
    ? `/races?date=${day}` : path;
  const dataKey = `${path}:${endpoint}`;
  const data = loaded?.key === dataKey ? loaded.data : undefined;
  const loadError = loaded?.key === dataKey ? loaded.error : undefined;
  const bankroll = status?.bankroll;
  const dockActiveId = path.startsWith("/races") ? "races" : path === "/stats" ? "stats" : path === "/history" ? "history" : path === "/challenge" ? "challenge" : "home";
  const dockItems: RubberDockItem[] = [
    { id: "home", title: "ホーム", icon: IconChart, href: BASE },
    { id: "races", title: "レース", icon: IconRace, href: `${BASE}/races` },
    { id: "stats", title: "統計", icon: IconTable, href: `${BASE}/stats` },
    { id: "history", title: "履歴", icon: IconCalendar, href: `${BASE}/history` },
    { id: "challenge", title: "練習", icon: IconZap, href: `${BASE}/challenge` },
  ];

  useEffect(() => {
    if (!token || isToolPage) return;
    let controller: AbortController | undefined;
    function load() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void api<Data>(endpoint, token, "GET", signal)
        .then((value) => { if (!signal.aborted) setLoaded({ key: dataKey, data: value }); })
        .catch((err: Error) => {
          if (signal.aborted) return;
          if (err instanceof SessionExpired) {
            localStorage.removeItem("turflab-token");
            setToken("");
            setStatus(undefined);
            setLoaded(undefined);
            setLoginError(err.message);
          } else setLoaded({ key: dataKey, error: err.message });
        });
      void api<CollectorStatus>("/status", token, "GET", signal)
        .then((value) => { if (!signal.aborted) setStatus(value); })
        .catch(() => {});
    }
    load();
    const timer = window.setInterval(load, 20_000);
    return () => { controller?.abort(); window.clearInterval(timer); };
  }, [token, dataKey, endpoint, refresh, isToolPage]);

  async function login(event: FormEvent) {
    event.preventDefault();
    try {
      await api("/status", input);
      localStorage.setItem("turflab-token", input); setToken(input); setInput(""); setLoginError("");
    } catch (err) { setLoginError((err as Error).message); }
  }

  async function collect() {
    setBusy(true); setControlError("");
    try {
      await api("/collect", token, status?.enabled ? "DELETE" : "POST");
      setRefresh((n) => n + 1);
    } catch (err) { setControlError((err as Error).message); }
    finally { setBusy(false); }
  }

  async function togglePurchasePause(paused: boolean) {
    setBusy(true); setControlError("");
    try {
      const result = await api<{ purchasesPaused: boolean }>("/purchase-pause", token, paused ? "DELETE" : "POST");
      setStatus((previous) => previous && { ...previous, purchasesPaused: result.purchasesPaused });
      setRefresh((n) => n + 1);
    } catch (err) { setControlError((err as Error).message); }
    finally { setBusy(false); }
  }

  async function syncPrograms() {
    setSyncing(true); setControlError(""); setSyncNotice("");
    try {
      const res = await api<{ date: string; venues: string[]; races: number; errors: string[] }>(
        `/programs/sync?date=${day}`,
        token,
        "POST",
      );
      setSyncNotice(`${res.date} の番組を取得しました（${res.venues.length}場・${res.races}R）${res.errors.length ? ` ※一部エラー: ${res.errors.length}場` : ""}`);
      setRefresh((n) => n + 1);
    } catch (err) {
      setControlError((err as Error).message);
    } finally {
      setSyncing(false);
    }
  }

  let content: ReactNode;
  if (path === "/studio") content = <Suspense fallback={<p role="status">研究スタジオを読み込み中</p>}>
    <ResearchStudio token={token} />
  </Suspense>;
  else if (path === "/challenge") content = <Suspense fallback={<p role="status">練習モードを読み込み中</p>}>
    <BoatChallenge token={token} />
  </Suspense>;
  else if (path === "/practice") content = <Suspense fallback={<p role="status">答え合わせ学習ポータルを読み込み中</p>}>
    <PracticePortal token={token} />
  </Suspense>;
  else if (loadError) content = <p className="alert" role="alert">{loadError}</p>;
  else if (!data) content = <section className="panel boat-loading" role="status"><p className="boat-muted">競艇データを取得中…</p></section>;
  else if ("race" in data) content = <RacePage detail={data} token={token} onRefresh={() => setRefresh((n) => n + 1)} />;
  else if ("forward" in data) content = <ResearchView data={data} />;
  else if ("totals" in data) content = <StatsPage stats={data} />;
  else if ("days" in data) content = <>
    <div className="page-heading">
      <div>
        <p className="eyebrow">ARCHIVE HISTORY</p>
        <h1>競艇の履歴</h1>
        <p>保存された開催日ごとの取得・仮想購入・精算の記録。</p>
      </div>
    </div>
    <section className="panel">
      <div className="section-heading">
        <h2>開催日一覧</h2>
        <span>{data.days.length}日</span>
      </div>
      {data.days.length ? <ul className="boat-history">{data.days.map((item) => <li key={item.date}>
        <TurfLink to={`${BASE}/races/${item.date}`} className="boat-history-date">{item.date}</TurfLink>
        <span className="boat-muted">対象 {item.races}R ／ 購入 {item.purchased}R ／ 精算 {item.settled}R ／ 結果 {item.results ?? item.settled}R</span>
      </li>)}</ul> : <p className="boat-muted">保存された開催日はありません。</p>}
    </section>
  </>;
  else {
    const venueSummaries = summarizeVenues(data.races);
    const timeBandSummaries = summarizeTimeBands(data.races);
    const activeVenue = venueSummaries.some((v) => v.venueName === venue) ? venue : "";
    const filtered = filterAndSortBoatRaces(data.races, {
      venue: activeVenue,
      timeBand,
      raceFilter,
      sigmaFilter,
      raceSort,
      hideFinished,
    });
    const venueGroups = viewMode === "venue" ? groupBoatRacesByVenue(filtered, raceSort) : [];
    const hourGroups = viewMode === "time" ? groupBoatRacesByHour(filtered, raceSort) : [];
    const groupKeys =
      viewMode === "venue"
        ? venueGroups.map((g) => `venue:${g.venueName}`)
        : viewMode === "time"
          ? hourGroups.map((g) => `hour:${g.key}`)
          : [];
    const toggleGroup = (key: string) => {
      setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
    };
    const setAllGroupsCollapsed = (collapsed: boolean) => {
      setCollapsedGroups((prev) => {
        const next = { ...prev };
        for (const key of groupKeys) next[key] = collapsed;
        return next;
      });
    };
    const frozenCount = data.races.filter((race) => race.tickets.length).length;
    const settledCount = data.races.filter((race) => race.net !== null).length;
    content = <>
      {path === "/" ? <>
        <div className="page-heading">
          <div>
            <p className="eyebrow">BOATRACE DASHBOARD</p>
            <h1>競艇ダッシュボード</h1>
            <p>公式結果で仮想購入を精算します。自動購入の稼働中は30分ごとに最大1レース、展示F補正ありの3連単2点を各100円で購入します。</p>
          </div>
        </div>
        <div className="day-summary">
          {bankroll && <>
            <div>
              <span>仮想資金残高</span>
              <strong>{money(bankroll.balance)}</strong>
              <small>開始資金 {money(bankroll.initial)}</small>
            </div>
            <div>
              <span>未精算の購入額</span>
              <strong>{money(bankroll.pending)}</strong>
              <small>累計購入 {money(bankroll.stake)}</small>
            </div>
            <div>
              <span>累計払戻</span>
              <strong>{money(bankroll.payout)}</strong>
              <small>累計返還 {money(bankroll.refund)}</small>
            </div>
            <div>
              <span>精算済み損益</span>
              <strong>{money(bankroll.balance + bankroll.pending - bankroll.initial)}</strong>
            </div>
          </>}
          <div>
            <span>本日の対象</span>
            <strong>{data.races.length}<small>R</small></strong>
            <small>凍結 {frozenCount}R · 精算 {settledCount}R</small>
          </div>
        </div>
        {status?.purchasesPaused && <p className="alert" role="status">新規の仮想購入を一時停止中です。</p>}
        {bankroll && !status?.purchasesPaused && bankroll.balance < 200 && (
          <p className="alert" role="status">残高不足のため新規の仮想購入を見送っています。</p>
        )}
      </> : <div className="page-heading">
        <div>
          <p className="eyebrow">RACE SCHEDULE</p>
          <h1>競艇のレース</h1>
          <p>{day} 開催の出走番組と凍結・精算状況。</p>
        </div>
      </div>}
      <section className="panel">
        <div className="section-heading">
          <h2>{day} 開催</h2>
          <div className="boat-view-tabs" role="tablist" aria-label="表示形式">
            {([
              ["venue", "レース場ごと"],
              ["time", "時間ごと"],
              ["list", "一覧"],
            ] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={viewMode === mode}
                className={`boat-view-tab ${viewMode === mode ? "is-active" : ""}`}
                onClick={() => { setViewMode(mode); setVisibleCount(24); }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {venueSummaries.length > 1 && (
          <div className="boat-chip-row" aria-label="レース場絞り込み">
            <button
              type="button"
              className={`boat-chip ${activeVenue === "" ? "is-active" : ""}`}
              onClick={() => { setVenue(""); setVisibleCount(24); }}
            >
              全場 <small>{data.races.length}</small>
            </button>
            {venueSummaries.map((v) => (
              <button
                key={v.venueName}
                type="button"
                className={`boat-chip ${activeVenue === v.venueName ? "is-active" : ""}`}
                onClick={() => { setVenue(activeVenue === v.venueName ? "" : v.venueName); setVisibleCount(24); }}
              >
                {v.venueName} <small>{v.count}</small>
              </button>
            ))}
          </div>
        )}
        <div className="boat-chip-row" aria-label="時間帯絞り込み">
          <button
            type="button"
            className={`boat-chip ${timeBand === "all" ? "is-active" : ""}`}
            onClick={() => { setTimeBand("all"); setVisibleCount(24); }}
          >
            全時間帯 <small>{data.races.length}</small>
          </button>
          {timeBandSummaries.map((tb) => (
            <button
              key={tb.band}
              type="button"
              disabled={tb.count === 0}
              className={`boat-chip ${timeBand === tb.band ? "is-active" : ""}`}
              onClick={() => { setTimeBand(timeBand === tb.band ? "all" : tb.band); setVisibleCount(24); }}
            >
              {tb.shortLabel} <small>{tb.count}</small>
            </button>
          ))}
        </div>
        <div className="boat-filter-bar">
          <label className="boat-venue-filter"><span>表示</span>
            <select value={raceFilter} onChange={(event) => { setRaceFilter(event.target.value as BoatRaceFilter); setVisibleCount(24); }}>
              <option value="all">全レース</option><option value="predicted">予想記録あり</option>
              <option value="waiting">未精算</option><option value="results">結果取得済</option>
              <option value="scheduled">締切前</option><option value="settled">精算済</option>
            </select>
          </label>
          <label className="boat-venue-filter"><span>並び順</span>
            <select value={raceSort} onChange={(event) => { setRaceSort(event.target.value as BoatRaceSort); setVisibleCount(24); }}>
              <option value="time">締切が早い順</option><option value="latest">締切が遅い順</option><option value="venue">開催場・R順</option><option value="sigma">級別σ昇順（研究）</option>
            </select>
          </label>
          <label className="boat-venue-filter"><span>級別ばらつき（研究）</span>
            <select value={sigmaFilter} onChange={(event) => { setSigmaFilter(event.target.value as BoatRaceSigmaFilter); setVisibleCount(24); }}>
              <option value="all">すべて</option><option value="small">小</option><option value="normal">普通</option>
              <option value="large">大</option><option value="missing">未判定（欠損）</option>
            </select>
          </label>
          <label className="boat-toggle-check">
            <input
              type="checkbox"
              checked={hideFinished}
              onChange={(event) => { setHideFinished(event.target.checked); setVisibleCount(24); }}
            />
            <span>終了分を隠す</span>
          </label>
        </div>
        <div className="boat-list-meta">
          <p className="boat-muted" role="status">
            {data.races.length}R中 {filtered.length}R該当
            {viewMode === "venue" && venueGroups.length > 0 && `（${venueGroups.length}場）`}
            {viewMode === "time" && hourGroups.length > 0 && `（${hourGroups.length}時間帯）`}
            {viewMode === "list" && ` ／ ${Math.min(visibleCount, filtered.length)}R表示`}
          </p>
          {viewMode !== "list" && groupKeys.length > 1 && (
            <div className="boat-group-actions">
              <button type="button" className="boat-link-btn" onClick={() => setAllGroupsCollapsed(false)}>すべて開く</button>
              <button type="button" className="boat-link-btn" onClick={() => setAllGroupsCollapsed(true)}>すべて閉じる</button>
            </div>
          )}
        </div>
        {!filtered.length ? (
          <p className="boat-muted">{data.races.length ? "条件に一致するレースはありません。" : "この日の公式番組はまだ保存されていません。"}</p>
        ) : viewMode === "venue" || viewMode === "time" ? (
          <div className="boat-groups">
            {(viewMode === "venue"
              ? venueGroups.map((group) => ({
                  key: `venue:${group.venueName}`,
                  title: group.venueName,
                  count: group.races.length,
                  timeRange: group.firstCutoff
                    ? `${formatJstTime(group.firstCutoff)}〜${formatJstTime(group.lastCutoff)}`
                    : null,
                  frozenCount: group.frozenCount,
                  settledCount: group.settledCount,
                  races: group.races,
                }))
              : hourGroups.map((group) => ({
                  key: `hour:${group.key}`,
                  title: group.label,
                  count: group.races.length,
                  timeRange: null,
                  frozenCount: group.frozenCount,
                  settledCount: group.settledCount,
                  races: group.races,
                }))
            ).map((group) => {
              const collapsed = Boolean(collapsedGroups[group.key]);
              return (
                <section className="boat-group" key={group.key}>
                  <button
                    type="button"
                    className="boat-group-header"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(group.key)}
                  >
                    <span className="boat-group-title">
                      <span className="boat-group-chevron" aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
                      <strong>{group.title}</strong>
                      <span className="boat-group-count">{group.count}R</span>
                    </span>
                    <span className="boat-group-meta">
                      {group.timeRange && <span>{group.timeRange}</span>}
                      {group.frozenCount > 0 && <span className="boat-group-badge">凍結 {group.frozenCount}</span>}
                      {group.settledCount > 0 && <span className="boat-group-badge is-settled">精算 {group.settledCount}</span>}
                    </span>
                  </button>
                  {!collapsed && (
                    <div className="boat-race-grid">
                      {group.races.map((race) => <RaceCard key={race.id} race={race} />)}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        ) : (
          <>
            <div className="boat-race-list">{filtered.slice(0, visibleCount).map((race) => <RaceCard key={race.id} race={race} />)}</div>
            {filtered.length > visibleCount && <button type="button" className="secondary" onClick={() => setVisibleCount((n) => n + 24)}>さらに表示（残り {filtered.length - visibleCount}R）</button>}
          </>
        )}
      </section>
    </>;
  }

  return <div className="app app-dock-layout boat-app">
    <main>
      <header>
        <div className="header-left">
          <TurfLink to={BASE} className="brand header-brand">
            <span className="brand-mark">T</span><span>TurfLab<small>競艇分析ノート</small></span>
          </TurfLink>
          <div className="breadcrumb">
            BOATRACE RESEARCH <span>/</span> {day.replaceAll("-", ".")}
          </div>
        </div>
        <div className="header-right">
          <span className="connection">
            {token ? (status?.enabled ? "公式自動収集中" : "ローカルDB (SQLite)") : "未接続"}
          </span>
          <SportSwitch boat />
          {token && <TurfLink to="/boatrace/practice">答え合わせ学習</TurfLink>}
          {token && <TurfLink to="/boatrace/studio">研究スタジオ</TurfLink>}
        </div>
      </header>
      {!token ? <section className="login panel">
        <p className="eyebrow">WELCOME TO TURFLAB</p>
        <h1>予想を残す。<br />根拠から、振り返る。</h1>
        <p>本人用の接続キーでログインしてください。この端末でログインを維持します。</p>
        <form onSubmit={(event) => { void login(event); }}>
          <label>本人用接続キー<input type="password" value={input} minLength={8} required autoComplete="off"
            onChange={(event) => setInput(event.target.value)} /></label>
          <button className="primary">接続する →</button>
          {loginError && <p role="alert">{loginError}</p>}
        </form>
        <small>競艇分析ノートは公式番組・展示情報・精算結果を記録します。</small>
      </section> : <>
        {!isToolPage && <div className="boat-collection">
          <span className="boat-collection-status">
            <span className={`boat-dot ${status?.enabled ? "is-live" : ""}`} aria-hidden="true" />
            公式データ {status ? status.enabled ? "自動収集中" : "自動収集停止中" : "状態確認中"}
            {status?.lastRun && ` ／ 最終巡回 ${jst(status.lastRun)} JST`}
          </span>
          {status && <div className="boat-collection-actions">
            {status.purchasesPaused !== undefined && <button type="button" className="secondary" disabled={busy}
              onClick={() => { void togglePurchasePause(status.purchasesPaused === true); }}>
              {status.purchasesPaused ? "仮想購入を再開" : "仮想購入を一時停止"}
            </button>}
            <button type="button" className="secondary" disabled={syncing} onClick={() => { void syncPrograms(); }}>
              {syncing ? "番組を取得中..." : `${day === today() ? "今日" : day}の番組を取得`}
            </button>
            <button type="button" className={status.enabled ? "secondary" : "primary"} disabled={busy} onClick={() => { void collect(); }}>
              {status.enabled ? "収集を停止" : "公式収集を開始"}
            </button>
          </div>}
          {syncNotice && <p className="boat-collection-msg" role="status">{syncNotice}</p>}
          {status?.issue && <p className="boat-collection-msg" role="status">{status.issue}</p>}
          {controlError && <p className="boat-collection-msg" role="alert">{controlError}</p>}
        </div>}
        {isRaceList && <div className="toolbar date-toolbar boat-date-toolbar" aria-label="開催日の選択">
          <button type="button" className="secondary" onClick={() => stepDay(-1)}>← 前日</button>
          <button type="button" className="secondary" onClick={() => changeDay(today())}>今日</button>
          <button type="button" className="secondary" onClick={() => stepDay(1)}>翌日 →</button>
          <label>開催日 <input type="date" aria-label="開催日" value={day} onChange={(event) => changeDay(event.target.value)} /></label>
        </div>}
        {content}
      </>}
      <footer>
        TurfLab <span>競艇の買い目と公式結果を、根拠から記録する。</span>
      </footer>
    </main>
    {token && (
      <RubberDock
        navLabel="競艇メニュー"
        items={dockItems}
        activeId={dockActiveId}
        onSelect={(id) => {
          const item = dockItems.find((entry) => entry.id === id);
          if (item?.href) navigateTo(item.href);
        }}
      />
    )}
  </div>;
}
