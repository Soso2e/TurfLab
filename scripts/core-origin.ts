// Shared Core-origin policy for the local workers (prediction / GitHub sync).
//
// Default operation stays loopback-only, exactly as before. Remote Core mode
// is an explicit opt-in (--remote-core flag or TURFLAB_REMOTE_CORE=1) for
// connecting to a Core deployed elsewhere (e.g. Cloudflare Workers). Remote
// mode accepts only credential-free https origins, and every API request
// still carries the Bearer API_TOKEN read from the DataHome .dev.vars, so
// the Core's owner authentication is unchanged.
export function remoteCoreEnabled(flag?: boolean): boolean {
  return flag === true || process.env.TURFLAB_REMOTE_CORE === "1";
}

export function assertCoreOrigin(origin: string, remoteCore: boolean): string {
  if (/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return origin;
  if (!remoteCore) throw new Error("LOOPBACK_REQUIRED");
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error("REMOTE_CORE_ORIGIN_INVALID");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  )
    throw new Error("REMOTE_CORE_ORIGIN_INVALID");
  return url.origin;
}
