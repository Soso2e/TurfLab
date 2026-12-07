import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { MarkdownView } from "./MarkdownView";

interface AiSession {
  raceId: string;
  conversationId: string | null;
  model: string;
  updatedAt: string;
}

interface AiMessage {
  id: number;
  raceId: string;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  jobId: string | null;
  createdAt: string;
}

interface AiJob {
  id: string;
  raceId: string;
  kind: "predict" | "chat";
  status: "pending" | "running" | "completed" | "failed";
  model: string;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface AiChatResponse {
  session: AiSession | null;
  messages: AiMessage[];
  activeJob: AiJob | null;
}

const QUICK_PROMPTS = [
  "3連単を点数絞るなら？",
  "展示を踏まえた穴目は？",
  "1号艇が飛ぶ展開はある？",
];

function jstClock(iso: string) {
  return new Date(iso).toLocaleTimeString("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function BoatRaceAiPanel({
  raceId,
  token,
  onPredicted,
}: {
  raceId: string;
  token: string;
  onPredicted?: () => void;
}) {
  const [chat, setChat] = useState<AiChatResponse | null>(null);
  const [input, setInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const prevJobStatusRef = useRef<string | null>(null);

  const loadChat = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(`/api/boatrace/races/${raceId}/ai-chat`, {
      method: "GET",
      signal,
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({ error: "AIチャット履歴を取得できません" })) as { error?: string };
      throw new Error(body.error ?? "AIチャット履歴を取得できません");
    }
    return await response.json() as AiChatResponse;
  }, [raceId, token]);

  useEffect(() => {
    const controller = new AbortController();
    prevJobStatusRef.current = null;
    void loadChat(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setChat(data);
        prevJobStatusRef.current = data.activeJob?.status ?? null;
        setError("");
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "読み込みに失敗しました");
        }
      });
    return () => controller.abort();
  }, [loadChat]);

  const isRunning = chat?.activeJob?.status === "pending" || chat?.activeJob?.status === "running";

  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => {
      void loadChat()
        .then((data) => {
          setChat(data);
          const prev = prevJobStatusRef.current;
          const next = data.activeJob?.status ?? null;
          prevJobStatusRef.current = next;
          if ((prev === "pending" || prev === "running") && next === "completed") {
            onPredicted?.();
          }
        })
        .catch(() => {});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [isRunning, loadChat, onPredicted]);

  async function requestAi(payload: { mode: "predict" | "chat"; message?: string }) {
    setSubmitting(true);
    setError("");
    try {
      const response = await fetch(`/api/boatrace/races/${raceId}/ai-chat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) {
        throw new Error(body.error ?? "Hydrogen への依頼に失敗しました");
      }
      const updated = await loadChat();
      setChat(updated);
      prevJobStatusRef.current = updated.activeJob?.status ?? null;
      if (payload.mode === "chat") setInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Hydrogen への依頼に失敗しました");
    } finally {
      setSubmitting(false);
    }
  }

  async function resetConversation() {
    setSubmitting(true);
    setError("");
    try {
      const response = await fetch(`/api/boatrace/races/${raceId}/ai-chat`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("履歴のクリアに失敗しました");
      const updated = await loadChat();
      setChat(updated);
      prevJobStatusRef.current = null;
    } catch (err) {
      setError(err instanceof Error ? err.message : "履歴のクリアに失敗しました");
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!input.trim() || submitting || isRunning) return;
    void requestAi({ mode: "chat", message: input.trim() });
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (input.trim() && !submitting && !isRunning) {
        void requestAi({ mode: "chat", message: input.trim() });
      }
    }
  }

  const messages = chat?.messages ?? [];
  const hasMessages = messages.length > 0;
  const activeJob = chat?.activeJob;

  return (
    <section className="panel boat-ai-panel">
      <div className="section-heading">
        <div className="boat-ai-heading">
          <h2>Hydrogen AI予想・チャット</h2>
          <span className="boat-ai-badge">
            {chat?.session?.model ?? "gemini-4-hydrogen-medium"}
          </span>
        </div>
        <div className="boat-ai-head-actions">
          {hasMessages && (
            <>
              <button
                type="button"
                className="secondary boat-ai-mini-btn"
                disabled={submitting || isRunning}
                onClick={() => { void requestAi({ mode: "predict" }); }}
              >
                最新情報で再予想
              </button>
              <button
                type="button"
                className="boat-link-btn"
                disabled={submitting || isRunning}
                onClick={() => { void resetConversation(); }}
              >
                履歴クリア
              </button>
            </>
          )}
        </div>
      </div>

      {!hasMessages && !isRunning && (
        <div className="boat-ai-empty">
          <p className="boat-muted">
            公式出走表・最新のスタート展示・TurfLab数理モデル（B13v3Ex / B13v4 / B13Ens / Hydro / B11）をもとに、
            ローカルCLIの <strong>Hydrogen</strong> が予想レポートを作成します。回答後はそのままチャットで深掘りできます。
          </p>
          <button
            type="button"
            className="primary boat-ai-run-btn"
            disabled={submitting}
            onClick={() => { void requestAi({ mode: "predict" }); }}
          >
            {submitting ? "依頼を送信中..." : "Hydrogen でAI予想を実行"}
          </button>
        </div>
      )}

      {hasMessages && (
        <div className="boat-ai-thread">
          {messages.map((msg) => (
            <article
              key={msg.id}
              className={`boat-ai-msg ${msg.role === "user" ? "is-user" : "is-assistant"}`}
            >
              <div className="boat-ai-msg-meta">
                <strong>{msg.role === "user" ? "あなた" : "Hydrogen"}</strong>
                <span>{jstClock(msg.createdAt)}</span>
              </div>
              {msg.role === "assistant" ? (
                <MarkdownView content={msg.content} />
              ) : (
                <p className="boat-ai-user-text">{msg.content}</p>
              )}
            </article>
          ))}
        </div>
      )}

      {isRunning && (
        <div className="boat-ai-status" role="status">
          <span className="boat-ai-spinner" aria-hidden="true" />
          <span>
            {activeJob?.status === "running"
              ? "Hydrogen CLI が分析・予想を作成中..."
              : "ローカルCLIワーカーの受付待ち...（boatrace:ai-worker が起動していることを確認してください）"}
          </span>
        </div>
      )}

      {activeJob?.status === "failed" && (
        <div className="boat-ai-error" role="alert">
          <p>AI実行エラー: {activeJob.error ?? "不明なエラー"}</p>
          <button
            type="button"
            className="secondary boat-ai-mini-btn"
            disabled={submitting}
            onClick={() => { void requestAi({ mode: "predict" }); }}
          >
            再試行
          </button>
        </div>
      )}

      {error && <p className="boat-ai-error" role="alert">{error}</p>}

      {hasMessages && (
        <form className="boat-ai-form" onSubmit={handleSubmit}>
          <div className="boat-ai-chips">
            {QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                className="boat-ai-chip"
                disabled={submitting || isRunning}
                onClick={() => { void requestAi({ mode: "chat", message: q }); }}
              >
                {q}
              </button>
            ))}
          </div>
          <div className="boat-ai-input-row">
            <textarea
              rows={2}
              value={input}
              placeholder="Hydrogen に続けて質問する（例：3号艇のまくり展開はどう？ / Enterで送信）"
              disabled={submitting || isRunning}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            <button
              type="submit"
              className="primary"
              disabled={submitting || isRunning || !input.trim()}
            >
              送信
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
