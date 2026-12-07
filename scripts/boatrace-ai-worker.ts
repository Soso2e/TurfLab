import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { emitOperationalEvent } from "../packages/shared/src/operational-event";
import { assertCoreOrigin, remoteCoreEnabled } from "./core-origin";
import { DEFAULT_HYDROGEN_MODEL, runHydrogenChat } from "./boatrace-ai-runner";

interface ClaimedJob {
  job: {
    id: string;
    raceId: string;
    kind: "predict" | "chat";
    prompt: string;
    model: string;
  } | null;
  conversationId?: string | null;
}

function todayJst(now = new Date()): string {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

function jstHour(now = new Date()): number {
  return new Date(now.getTime() + 9 * 3600_000).getUTCHours();
}

async function resolveApiToken(dataHome: string): Promise<string> {
  const candidates = [
    path.join(dataHome, ".dev.vars"),
    path.join(process.cwd(), "workers/api/.dev.vars"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const vars = await readFile(file, "utf8");
    const token = vars.match(/^API_TOKEN="([0-9]{8}|[A-Za-z0-9_-]{24,})"\r?$/m)?.[1];
    if (token) return token;
  }
  throw new Error("API_TOKEN_MISSING");
}

async function main() {
  const { values } = parseArgs({
    options: {
      "data-home": { type: "string" },
      once: { type: "boolean" },
      "sync-only": { type: "boolean" },
      model: { type: "string", default: DEFAULT_HYDROGEN_MODEL },
      origin: { type: "string", default: "http://127.0.0.1:8787" },
      "remote-core": { type: "boolean" },
      "interval-ms": { type: "string", default: "2000" },
    },
  });

  const dataHome = path.resolve(
    values["data-home"] ?? path.join(process.env.LOCALAPPDATA ?? ".", "TurfLab"),
  );
  const workDir = path.join(dataHome, "boatrace-ai");
  await mkdir(workDir, { recursive: true });

  const remoteCore = remoteCoreEnabled(values["remote-core"]);
  const coreOrigin = assertCoreOrigin(values.origin!, remoteCore);
  const token = await resolveApiToken(dataHome);
  const intervalMs = Math.max(1000, Number(values["interval-ms"] ?? 2000) || 2000);

  const api = async <T>(route: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${coreOrigin}/api/boatrace${route}`, {
      method: body !== undefined ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`BOATRACE_API_HTTP_${response.status}: ${text.slice(0, 200)}`);
    }
    return await response.json() as T;
  };

  let syncedDate = "";
  const ensureMorningPrograms = async (force = false) => {
    const date = todayJst();
    if (!force && syncedDate === date) return;
    if (!force && jstHour() < 6) return;
    try {
      if (!force) {
        const list = await api<{ races: unknown[] }>(`/races?date=${date}`);
        if (list.races.length > 0) {
          syncedDate = date;
          return;
        }
      }
      const res = await api<{ date: string; venues: string[]; races: number; errors: string[] }>(
        `/programs/sync?date=${date}`,
        {},
      );
      syncedDate = date;
      emitOperationalEvent({
        event: "boatrace.programs.synced",
        component: "boatrace-ai-worker",
        date: res.date,
        venues: res.venues.length,
        races: res.races,
        errors: res.errors.length,
      });
    } catch (err) {
      emitOperationalEvent({
        event: "boatrace.programs.sync_failed",
        component: "boatrace-ai-worker",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (values["sync-only"]) {
    await ensureMorningPrograms(true);
    return;
  }

  emitOperationalEvent({
    event: "boatrace.ai_worker.started",
    component: "boatrace-ai-worker",
    model: values.model!,
    interval_ms: intervalMs,
  });

  let stopping = false;
  process.on("SIGINT", () => { stopping = true; });
  process.on("SIGTERM", () => { stopping = true; });

  while (!stopping) {
    await ensureMorningPrograms(false);

    try {
      const claimed = await api<ClaimedJob>("/ai-jobs/claim", {});
      if (claimed.job) {
        const job = claimed.job;
        const jobDir = path.join(workDir, job.raceId);
        try {
          const result = await runHydrogenChat({
            directory: jobDir,
            prompt: job.prompt,
            model: job.model || values.model!,
            conversationId: claimed.conversationId ?? null,
          });
          await api(`/ai-jobs/${job.id}/complete`, {
            status: "completed",
            response: result.response,
            conversationId: result.conversationId,
            model: result.model,
          });
          emitOperationalEvent({
            event: "boatrace.ai_job.completed",
            component: "boatrace-ai-worker",
            job_id: job.id,
            race_id: job.raceId,
            kind: job.kind,
            model: result.model,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await api(`/ai-jobs/${job.id}/complete`, {
            status: "failed",
            error: message,
          }).catch(() => {});
          emitOperationalEvent({
            event: "boatrace.ai_job.failed",
            component: "boatrace-ai-worker",
            job_id: job.id,
            race_id: job.raceId,
            error: message,
          });
        }
        continue;
      }
    } catch (err) {
      emitOperationalEvent({
        event: "boatrace.ai_worker.poll_error",
        component: "boatrace-ai-worker",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (values.once || stopping) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

void main();
