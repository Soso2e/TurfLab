import { useState } from "react";
type Job = { id: string; actor: string; hypothesis: string; state: "queued" | "running" | "completed" | "failed" | "cancelled" };
export function StudioJobs({ planText, onResult }: { planText: string; onResult: (input: unknown) => void }) {
  const [token, setToken] = useState("");
  const [hypothesis, setHypothesis] = useState("");
  const [requestId, setRequestId] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [catalog, setCatalog] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function api(path: string, body?: unknown): Promise<unknown> {
    const response = await fetch("/research/v1" + path, { method: body === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error("研究API: HTTP " + response.status);
    return response.json() as Promise<unknown>;
  }
  async function refresh() {
    const response = await api("/jobs") as { jobs: Job[]; halted: boolean };
    if (!Array.isArray(response.jobs)) throw new Error("不正なジョブ一覧");
    setJobs(response.jobs);
    setMessage(response.halted ? "Worker停止中。ローカル管理者による確認が必要です。" : "履歴を更新しました");
  }
  async function act(task: () => Promise<void>) {
    setBusy(true); setMessage("");
    try { await task(); } catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname);
  if (!local) return <section className="panel"><h2>研究ジョブ</h2><p>現在はローカル開発サーバーのみ接続可能です。外部公開は未設定です。</p></section>;
  return <section className="panel">
    <h2>研究ジョブ / AI共通API</h2>
    <p>ローカル研究サーバー起動時のみ利用できます。本番接続キーとは別の研究専用キーを使用します。キーはこの画面にのみ保持します。</p>
    <label>研究専用キー<input type="password" autoComplete="off" value={token} disabled={busy} onChange={(e) => {
      setToken(e.target.value); setJobs([]); setCatalog(""); setMessage("");
    }} /></label>
    <button className="secondary" disabled={busy || !token} onClick={() => void act(async () => {
      setCatalog(JSON.stringify(await api("/catalog"), null, 2)); await refresh();
    })}>接続・履歴更新</button>
    {catalog && <details><summary>利用可能なモデル・制約</summary><pre style={{ whiteSpace: "pre-wrap" }}>{catalog}</pre></details>}
    <label>仮説<textarea value={hypothesis} maxLength={2000} onChange={(e) => setHypothesis(e.target.value)} /></label>
    <label>実験リクエストID（再送時は同じID）<input value={requestId} maxLength={80} onChange={(e) => setRequestId(e.target.value)} /></label>
    <button className="secondary" disabled={busy || !token} onClick={() => setRequestId(crypto.randomUUID())}>新規IDを生成</button>
    <button className="primary" disabled={busy || !token || !planText || !hypothesis.trim() || !requestId} onClick={() => void act(async () => {
      await api("/jobs", { requestId, hypothesis, plan: JSON.parse(planText) as unknown });
      await refresh();
    })}>上の実験条件でジョブ登録</button>
    <p role="status">{message}</p>
    <div style={{ overflowX: "auto" }}><table><thead><tr><th>担当</th><th>仮説</th><th>状態</th><th>操作</th></tr></thead>
      <tbody>{jobs.map((job) => <tr key={job.id}><td>{job.actor}</td><td>{job.hypothesis}</td><td>{job.state}</td><td>
        {job.state === "completed" && <button className="secondary" disabled={busy} onClick={() => void act(async () => {
          onResult(await api("/jobs/" + job.id + "/result"));
        })}>結果表示</button>}
        {job.state === "queued" && <button className="secondary" disabled={busy} onClick={() => void act(async () => {
          await api("/jobs/" + job.id + "/cancel", {}); await refresh();
        })}>取消</button>}
      </td></tr>)}</tbody></table></div>
    <p>実行中の取消は非対応。完了確認は「接続・履歴更新」を押してください。</p>
  </section>;
}
