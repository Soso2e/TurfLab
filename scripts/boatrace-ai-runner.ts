import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { obj, type Row } from "../packages/shared/src/domain";
import { aiChildEnv } from "./ai-child-env";

export const DEFAULT_HYDROGEN_MODEL = "gemini-4-hydrogen-medium";
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 4_000_000;

export function buildHydrogenArgs(options: {
  model: string;
  conversationId?: string | null;
  allowShell?: boolean;
}): string[] {
  const args = [
    "--model",
    options.model,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
  ];
  if (options.conversationId) {
    args.push("--conversation", options.conversationId);
  }
  if (!options.allowShell) {
    args.push("--settings", JSON.stringify({ permissions: { deny: ["command(*)"] } }));
  }
  return args;
}

export function parseHydrogenStream(stdout: string): {
  response: string;
  conversationId: string | null;
} {
  let conversationId: string | null = null;
  let result: Row | undefined;

  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: Row;
    try {
      event = obj(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (typeof event.conversation_id === "string" && event.conversation_id) {
      conversationId = event.conversation_id;
    }
    if (event.event === "result" && event.result && typeof event.result === "object") {
      result = obj(event.result);
      if (typeof result.conversation_id === "string" && result.conversation_id) {
        conversationId = result.conversation_id;
      }
    }
  }

  if (!result || result.status !== "SUCCESS") {
    throw new Error("HYDROGEN_RESULT_FAILED");
  }
  const response = typeof result.response === "string" ? result.response.trim() : "";
  if (!response) {
    throw new Error("HYDROGEN_EMPTY_RESPONSE");
  }
  return { response, conversationId };
}

export async function runHydrogenChat(options: {
  directory: string;
  prompt: string;
  model?: string;
  conversationId?: string | null;
  allowShell?: boolean;
  timeoutMs?: number;
}): Promise<{ response: string; conversationId: string | null; model: string }> {
  const model = options.model?.trim() || DEFAULT_HYDROGEN_MODEL;
  const allowShell = options.allowShell ?? process.env.TURFLAB_GEMINI_ALLOW_SHELL === "1";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  await mkdir(options.directory, { recursive: true });

  const args = buildHydrogenArgs({
    model,
    conversationId: options.conversationId,
    allowShell,
  });

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("agy", args, {
      cwd: options.directory,
      env: aiChildEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let bytes = 0;
    let stopped = false;
    let out = "";
    let errText = "";

    const stop = () => {
      stopped = true;
      if (process.platform === "win32" && child.pid) {
        execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(stop, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      out += chunk.toString("utf8");
      if (bytes > MAX_OUTPUT_BYTES) stop();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errText.length < 4000) errText += chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("HYDROGEN_START_FAILED"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stopped) {
        reject(new Error("HYDROGEN_TIMEOUT"));
      } else if (code !== 0) {
        reject(new Error(`HYDROGEN_EXIT_FAILED (${code}): ${errText.slice(0, 200)}`));
      } else {
        resolve(out);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ event: "user", message: { content: options.prompt } }) + "\n");
  });

  const parsed = parseHydrogenStream(stdout);
  return { ...parsed, model };
}
