import { afterEach, describe, expect, it } from "vitest";
import { assertCoreOrigin, remoteCoreEnabled } from "../scripts/core-origin";

const savedEnv = process.env.TURFLAB_REMOTE_CORE;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.TURFLAB_REMOTE_CORE;
  else process.env.TURFLAB_REMOTE_CORE = savedEnv;
});

describe("assertCoreOrigin", () => {
  it("accepts loopback http origins with remote mode off or on", () => {
    expect(assertCoreOrigin("http://127.0.0.1:8787", false)).toBe(
      "http://127.0.0.1:8787",
    );
    expect(assertCoreOrigin("http://127.0.0.1:8790", true)).toBe(
      "http://127.0.0.1:8790",
    );
  });

  it("rejects https origins while remote mode is off", () => {
    expect(() =>
      assertCoreOrigin("https://turflab.example.workers.dev", false),
    ).toThrow("LOOPBACK_REQUIRED");
  });

  it("accepts credential-free https origins in remote mode and normalizes them", () => {
    expect(assertCoreOrigin("https://turflab.example.workers.dev", true)).toBe(
      "https://turflab.example.workers.dev",
    );
    expect(assertCoreOrigin("https://turflab.example.workers.dev/", true)).toBe(
      "https://turflab.example.workers.dev",
    );
    expect(assertCoreOrigin("https://core.example.com:8443", true)).toBe(
      "https://core.example.com:8443",
    );
  });

  it("rejects non-loopback http origins even in remote mode", () => {
    expect(() => assertCoreOrigin("http://core.example.com:8787", true)).toThrow(
      "REMOTE_CORE_ORIGIN_INVALID",
    );
  });

  it("rejects https origins with credentials, paths, or queries in remote mode", () => {
    expect(() =>
      assertCoreOrigin("https://user:pass@core.example.com", true),
    ).toThrow("REMOTE_CORE_ORIGIN_INVALID");
    expect(() => assertCoreOrigin("https://core.example.com/api", true)).toThrow(
      "REMOTE_CORE_ORIGIN_INVALID",
    );
    expect(() => assertCoreOrigin("https://core.example.com/?x=1", true)).toThrow(
      "REMOTE_CORE_ORIGIN_INVALID",
    );
  });

  it("rejects unparsable origins in remote mode", () => {
    expect(() => assertCoreOrigin("not a url", true)).toThrow(
      "REMOTE_CORE_ORIGIN_INVALID",
    );
  });
});

describe("remoteCoreEnabled", () => {
  it("is true for the flag or TURFLAB_REMOTE_CORE=1 only", () => {
    delete process.env.TURFLAB_REMOTE_CORE;
    expect(remoteCoreEnabled(true)).toBe(true);
    expect(remoteCoreEnabled(false)).toBe(false);
    expect(remoteCoreEnabled(undefined)).toBe(false);
    process.env.TURFLAB_REMOTE_CORE = "1";
    expect(remoteCoreEnabled(false)).toBe(true);
    process.env.TURFLAB_REMOTE_CORE = "true";
    expect(remoteCoreEnabled(false)).toBe(false);
  });
});
