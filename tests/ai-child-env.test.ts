import { describe, expect, it } from "vitest";
import { aiChildEnv, configuredCodexModel } from "../scripts/ai-child-env";

describe("aiChildEnv", () => {
  it("passes proxy variables through so CLIs can reach the network", () => {
    const env = aiChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/test",
      HTTPS_PROXY: "http://proxy.example:3128",
      https_proxy: "http://proxy.example:3128",
      NO_PROXY: "localhost,127.0.0.1",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HTTPS_PROXY).toBe("http://proxy.example:3128");
    expect(env.https_proxy).toBe("http://proxy.example:3128");
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1");
  });

  it("keeps unrelated secrets out of the child environment", () => {
    const env = aiChildEnv({
      PATH: "/usr/bin",
      API_TOKEN: "should-not-leak",
      OPENAI_API_KEY: "should-not-leak",
      GITHUB_TOKEN: "should-not-leak",
    });
    expect(Object.keys(env)).toEqual(["PATH"]);
  });
});

describe("configuredCodexModel", () => {
  it("defaults to gpt-6.2-sol and honours TURFLAB_CODEX_MODEL", () => {
    expect(configuredCodexModel({})).toBe("gpt-6.2-sol");
    expect(configuredCodexModel({ TURFLAB_CODEX_MODEL: "gpt-6.1-sol" })).toBe(
      "gpt-6.1-sol",
    );
  });
});
