import { useState } from "react";
import { parseStudioPlan, expandStudioPlan, STUDIO_VERSION, STUDIO_SELECTIONS } from "../../../packages/shared/src/boatrace-research-studio";
import { TARGET_RATES, type StrategySpec } from "../../../packages/shared/src/boatrace-strategy";
import { TurfLink } from "./SportNavigation";
import { StudioJobs } from "./StudioJobs";
import { StudioExplorer } from "./StudioExplorer";
import { StudioModelBuilder } from "./StudioModelBuilder";

type ReportRow = { id: string; candidates: number; normal: number; hits: number; hitRate: number | null;
  roi: number | null; net: number; maxLosingStreak: number };
function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("不正なレポート");
  return v as Record<string, unknown>;
}
function number(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("不正な数値");
  return v;
}
function nullable(v: unknown) { return v === null ? null : number(v); }
function readReport(input: unknown) {
  const r = record(input);
  if (r.version !== STUDIO_VERSION || r.mode !== "retrospective-only" ||
      typeof r.id !== "string" || !/^[a-f0-9]{64}$/.test(r.id) || !Array.isArray(r.reports)) throw new Error("未対応のレポート形式");
  const plan = parseStudioPlan(r.plan);
  const allowed = new Set(expandStudioPlan(plan).map((s) => s.id));
  const rows: ReportRow[] = r.reports.map((item: unknown) => {
    const row = record(item), spec = record(row.spec), p = record(row.performance);
    if (typeof spec.id !== "string" || !allowed.delete(spec.id)) throw new Error("実験IDの重複・不一致");
    return { id: spec.id, candidates: number(row.candidates), normal: number(p.normal), hits: number(p.hits),
      hitRate: nullable(p.hitRate), roi: nullable(p.roi), net: number(p.net), maxLosingStreak: number(p.maxLosingStreak) };
  });
  if (allowed.size) throw new Error("実験結果の欠落");
  return { id: r.id, plan, rows };
}
function pct(value: number | null) { return value === null ? "—" : (value * 100).toFixed(1) + "%"; }
function downloadPlan(text: string) {
  const url = URL.createObjectURL(new Blob([text + "\n"], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = "research-studio-plan.json"; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function ResearchStudio({ token }: { token: string }) {
  const [selectedModels, setSelectedModels] = useState<string[]>(["B13", "B13v3Ex"]);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [selections, setSelections] = useState<StrategySpec["selection"][]>(["none", "existing", "model"]);
  const [rates, setRates] = useState<number[]>([100, 50, 20, 10]);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [report, setReport] = useState<ReturnType<typeof readReport>>();
  const [error, setError] = useState("");
  const unselectedModels = availableModels.filter((model) => !selectedModels.includes(model));
  let planText = "", count = 0, planError = "";
  try {
    const plan = parseStudioPlan({ version: STUDIO_VERSION, modelIds: selectedModels,
      selections, targetRates: rates, from, to });
    count = expandStudioPlan(plan).length; planText = JSON.stringify(plan, null, 2);
  } catch (err) { planError = err instanceof Error ? err.message : String(err); }
  return <>
    <div className="page-heading"><div>
      <h1>競艇研究スタジオ</h1>
      <TurfLink to="/boatrace">競艇ホームへ戻る</TurfLink></div></div>
    {token && <StudioExplorer key={token} token={token} onModelsChange={setAvailableModels} />}
    {token && <StudioModelBuilder key={`builder-${token}`} token={token} />}
    <section className="panel">
      <h2>選別戦略のバックテスト</h2>
      <p>現段階は三連単・既存モデル固有の1〜2点・1R 200円の評価器のみ対応。展示の扱いはキャッシュ済みモデルに依存します。</p>
      <div className="studio-model-picker">
        <label>モデルID（複数選択）
          <select value="" disabled={unselectedModels.length === 0} onChange={(e) => {
            const value = e.target.value;
            if (value && !selectedModels.includes(value)) setSelectedModels((old) => [...old, value]);
          }}>
            <option value="">
              {availableModels.length === 0
                ? "利用可能なモデルを取得中（条件別ビューから読込）"
                : unselectedModels.length === 0
                  ? "利用可能なモデルはすべて選択済み"
                  : "モデルを追加..."}
            </option>
            {unselectedModels.map((model) => <option key={model} value={model}>{model}</option>)}
          </select>
        </label>
        <div className="studio-model-chips" aria-label="選択中のモデルID">
          {selectedModels.length === 0
            ? <span className="boat-muted">モデルが選択されていません</span>
            : selectedModels.map((model) => (
              <button key={model} type="button" className="studio-model-chip"
                aria-label={`${model} を解除`}
                onClick={() => setSelectedModels((old) => old.filter((item) => item !== model))}>
                {model} ×
              </button>
            ))}
        </div>
        {selectedModels.length > 0 && <p className="boat-muted">指定中: {selectedModels.join(", ")}</p>}
      </div>
      <fieldset><legend>選定方法</legend>{STUDIO_SELECTIONS.map((s) => <label key={s} className="boat-toggle-check">
        <input type="checkbox" checked={selections.includes(s)} onChange={(e) => setSelections((old) => e.target.checked ? [...old, s] : old.filter((v) => v !== s))} />{s}
      </label>)}</fieldset>
      <fieldset><legend>目標選定率（%）</legend>{TARGET_RATES.map((rate) => <label key={rate} className="boat-toggle-check">
        <input type="checkbox" checked={rates.includes(rate)} onChange={(e) => setRates((old) => e.target.checked ? [...old, rate] : old.filter((v) => v !== rate))} />{rate}
      </label>)}</fieldset>
      <div className="toolbar"><label>開始日<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label>終了日<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label></div>
      <p role="status">{count} ケース（上限256）{planError && " ／ " + planError}</p>
      <button type="button" className="primary" disabled={!planText} onClick={() => downloadPlan(planText)}>実験JSONを保存</button>
      <p className="boat-muted">ローカルCLIまたは下の研究ジョブから計算できます。</p>
      <code>npx tsx scripts/boatrace-research-studio.ts run --plan PLAN --data DATA --cache CACHE --out OUT</code>
    </section>
    <StudioJobs planText={planText} onResult={(input) => { setReport(readReport(input)); setError(""); }} />
    <section className="panel">
      <h2>評価結果を読み込む</h2>
      <label>CLI出力の report.json<input type="file" accept=".json,application/json" onChange={(e) => {
        const file = e.target.files?.[0]; setReport(undefined); setError("");
        if (!file) return;
        if (file.size > 20_000_000) { setError("ファイル上限20MB"); return; }
        void file.text().then((text) => setReport(readReport(JSON.parse(text)))).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
      }} /></label>
      {error && <p role="alert">{error}</p>}
      {report && <><p>過去データ探索のみ・独立評価ではありません。入力ファイルの真正性はCLIで確認してください。</p>
        <p>{report.plan.from} 〜 {report.plan.to} ／ {report.rows.length} ケース</p>
        <div style={{ overflowX: "auto" }}><table><thead><tr>
          {["戦略", "候補", "通常精算", "的中", "的中率", "仮想回収率", "仮想損益", "最大連敗"].map((label) => <th key={label}>{label}</th>)}
        </tr></thead><tbody>{report.rows.map((r) => <tr key={r.id}><td>{r.id}</td><td>{r.candidates}</td><td>{r.normal}</td><td>{r.hits}</td>
          <td>{pct(r.hitRate)}</td><td>{pct(r.roi)}</td><td>{r.net.toLocaleString("ja-JP")}</td><td>{r.maxLosingStreak}</td></tr>)}</tbody></table></div></>}
    </section>
  </>;
}
