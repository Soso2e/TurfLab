// ランナーからCoreへの通信。接続が切れたときだけ短く待ってやり直す。
export type CoreApi = (route: string, body?: unknown) => Promise<Record<string, unknown>>;

const RETRY_WAITS_MS = [500, 2000, 5000];

/** 受け取りは、やり直すと1件を二重に受け取った扱いになる。次の周回に任せる。 */
const retryable = (route: string) => !route.split("?")[0]!.endsWith("/claim");

export function createCoreApi(params: {
  origin: string;
  token: string;
  fetchImpl?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}): CoreApi {
  const call = params.fetchImpl ?? fetch;
  const wait = params.wait ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  return async (route, body) => {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await call(`${params.origin}/api${route}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { Authorization: `Bearer ${params.token}`, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        // 時間切れはCoreが処理中のことがあるため、やり直さない。
        const delay = RETRY_WAITS_MS[attempt];
        if (delay === undefined || !retryable(route) || (error instanceof Error && error.name === "TimeoutError")) throw error;
        await wait(delay);
        continue;
      }
      if (!response.ok) {
        // Core自身の返事は必ず {error} を持つ。無い5xxは、手前の中継でCoreとの接続が切れたもの。
        const body = await response.json().catch(() => null) as { error?: unknown } | null;
        const delay = RETRY_WAITS_MS[attempt];
        if (response.status >= 500 && !body?.error && delay !== undefined && retryable(route)) {
          await wait(delay);
          continue;
        }
        throw new Error(`CORE_HTTP_${response.status}`);
      }
      return (await response.json()) as Record<string, unknown>;
    }
  };
}

/** AIの処理は数分かかる。その間も生存通知を送り、画面に「動いていない」と出さない。 */
export async function withHeartbeat<T>(beat: () => Promise<unknown>, work: () => Promise<T>, everyMs = 10_000): Promise<T> {
  const timer = setInterval(() => { void beat().catch(() => {}); }, everyMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}
