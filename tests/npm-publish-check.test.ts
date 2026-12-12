/**
 * The release preflight: npm must accept the publish through trusted
 * publishing or the NPM_TOKEN secret, and when neither works the release
 * stops before anything is versioned, with both fixes in the log.
 */
import { describe, it, expect } from "vitest";
// @ts-expect-error - plain ESM module, no types
import { checkNpmPublish } from "../scripts/check-npm-publish.mjs";

type Call = { url: string; method: string; authorization: string | undefined };

const ACTIONS_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/id?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  GITHUB_REPOSITORY: "acme/widget",
  GITHUB_WORKFLOW_REF: "acme/widget/.github/workflows/release.yml@refs/heads/main",
};

/** GitHub's token endpoint, then npm's exchange answering `exchangeStatus` */
const fakeFetch = (exchangeStatus: number, calls: Call[]) =>
  async (input: URL | string, init: { method?: string; headers?: Record<string, string> } = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? "GET", authorization: init.headers?.Authorization });
    if (url.startsWith("https://token.actions.example/")) {
      return new Response(JSON.stringify({ value: "github-id-token" }), { status: 200 });
    }
    if (exchangeStatus >= 200 && exchangeStatus < 300) {
      return new Response(JSON.stringify({ token: "npm-publish-token-secret" }), { status: exchangeStatus });
    }
    return new Response(JSON.stringify({ message: "no trusted publisher" }), { status: exchangeStatus });
  };

const run = (options: Record<string, unknown>) =>
  checkNpmPublish({ npmVersion: "11.19.1", packageName: "widget", ...options });

describe("release preflight: will npm accept the publish", () => {
  it("accepts trusted publishing, the way npm publish will ask for it", async () => {
    const calls: Call[] = [];
    let whoamiCalls = 0;
    const result = await run({
      env: ACTIONS_ENV,
      fetchImpl: fakeFetch(201, calls),
      whoami: () => { whoamiCalls += 1; return null; },
    });
    expect(result.ok).toBe(true);
    expect(result.method).toBe("trusted-publishing");
    expect(whoamiCalls).toBe(0);

    const [idRequest, exchange] = calls;
    expect(new URL(idRequest.url).searchParams.get("audience")).toBe("npm:registry.npmjs.org");
    expect(new URL(idRequest.url).searchParams.get("api-version")).toBe("2.0");
    expect(idRequest.authorization).toBe("Bearer request-token");
    expect(exchange).toEqual({
      url: "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/widget",
      method: "POST",
      authorization: "Bearer github-id-token",
    });
    // The exchanged token is checked for, never shown
    expect(result.lines.join("\n")).not.toContain("npm-publish-token-secret");
  });

  it("falls back to a working NPM_TOKEN and says trusted publishing is missing", async () => {
    const result = await run({ env: ACTIONS_ENV, fetchImpl: fakeFetch(404, []), whoami: () => "maintainer" });
    expect(result.ok).toBe(true);
    expect(result.method).toBe("token");
    expect(result.lines.join("\n")).toContain("Publishing as maintainer");
    expect(result.lines.join("\n")).toContain("HTTP 404");
  });

  it("stops with both fixes when the token expired and nothing is trusted", async () => {
    const result = await run({ env: ACTIONS_ENV, fetchImpl: fakeFetch(404, []), whoami: () => null });
    expect(result.ok).toBe(false);
    const log = result.lines.join("\n");
    expect(result.lines[0]).toContain("nothing was versioned, tagged or published");
    expect(log).toContain("npm trust github widget --repo acme/widget --file release.yml --allow-publish");
    expect(log).toContain("gh secret set NPM_TOKEN --repo acme/widget");
  });

  it("names the missing id-token permission instead of calling anything", async () => {
    const calls: Call[] = [];
    const result = await run({ env: {}, fetchImpl: fakeFetch(201, calls), whoami: () => null });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect(result.lines.join("\n")).toContain("id-token: write");
  });

  it("does not count on trusted publishing with an npm too old to use it", async () => {
    const result = await run({
      env: ACTIONS_ENV,
      fetchImpl: fakeFetch(201, []),
      whoami: () => null,
      npmVersion: "10.9.2",
    });
    expect(result.ok).toBe(false);
    expect(result.lines.join("\n")).toContain("npm 10.9.2 cannot use it");
  });

  it("escapes a scoped package name the way npm does", async () => {
    const calls: Call[] = [];
    await run({
      env: ACTIONS_ENV,
      fetchImpl: fakeFetch(201, calls),
      whoami: () => null,
      packageName: "@acme/widget",
    });
    expect(calls[1].url).toBe("https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@acme%2fwidget");
  });
});
