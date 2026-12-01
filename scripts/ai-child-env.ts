/**
 * Environment for AI CLI child processes (codex / agy / claude).
 *
 * The environment is deliberately scrubbed: only the variables the CLIs
 * need to start and to reach the network are passed, so unrelated
 * secrets in the worker's own environment (API tokens, bridge
 * credentials) never leak into an AI subprocess.
 *
 * Proxy variables are part of the allowlist: on hosts that can only
 * reach the internet through an HTTP(S) proxy (servers, VMs), the CLIs
 * cannot connect at all without them. They carry routing configuration,
 * not application credentials.
 */
const CHILD_ENV_KEYS = [
  "PATH",
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
] as const;

export function aiChildEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS)
    if (source[key]) env[key] = source[key];
  return env;
}

/**
 * Codex model for deployments whose login cannot serve the default
 * gpt-6.2-sol (e.g. a ChatGPT-account Codex login, whose catalog offers
 * gpt-6.1-sol instead). Unset keeps the historical default everywhere.
 */
export function configuredCodexModel(
  source: NodeJS.ProcessEnv = process.env,
): string {
  return source.TURFLAB_CODEX_MODEL || "gpt-6.2-sol";
}
