/**
 * Says, before release-it touches anything, whether npm will accept the
 * publish, and what to do when it will not.
 *
 * The release used to stop at release-it's own `npm whoami` check ("Not
 * authenticated with npm") once the NPM_TOKEN secret expired, which npm
 * write tokens do. Trusted publishing does not expire: GitHub vouches for
 * this workflow and npm hands back a token for this one package. But
 * `npm whoami` cannot see it, because npm only makes that exchange inside
 * `npm publish`. So the workflow skips release-it's check and runs this
 * one, which accepts either route and names both fixes when neither works.
 *
 * Nothing secret is printed: the exchanged token is read for its presence
 * and dropped.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
/** The first npm that exchanges a GitHub OIDC token when publishing */
export const MIN_NPM_FOR_TRUSTED_PUBLISHING = "11.5.1";

const atLeast = (version, minimum) => {
  const parts = (value) => String(value).split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
};

/** npm's escapedName: a scoped name keeps its @ and escapes the slash */
const escapePackageName = (name) => String(name).replace("/", "%2f");

/**
 * Asks GitHub for an OIDC token meant for npm, then asks npm to trade it
 * for a publish token, exactly as `npm publish` will.
 * @returns {Promise<{ok: boolean, detail: string}>}
 */
export async function probeTrustedPublishing({ env, fetchImpl, packageName, registry }) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    return { ok: false, detail: "no OIDC token: the job needs `permissions: id-token: write`" };
  }
  let idToken;
  try {
    const url = new URL(requestUrl);
    url.searchParams.append("audience", `npm:${new URL(registry).hostname}`);
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${requestToken}` },
    });
    if (!response.ok) return { ok: false, detail: `GitHub refused an OIDC token (HTTP ${response.status})` };
    idToken = (await response.json())?.value;
  } catch (error) {
    return { ok: false, detail: `GitHub OIDC token request failed: ${error?.message ?? error}` };
  }
  if (!idToken) return { ok: false, detail: "GitHub returned no OIDC token" };

  try {
    const exchange = new URL(`/-/npm/v1/oidc/token/exchange/package/${escapePackageName(packageName)}`, registry);
    const response = await fetchImpl(exchange, {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${idToken}` },
    });
    if (!response.ok) {
      return { ok: false, detail: `not set up for ${packageName} (npm answered HTTP ${response.status})` };
    }
    const body = await response.json().catch(() => null);
    return body?.token
      ? { ok: true, detail: "npm trusts this workflow" }
      : { ok: false, detail: "npm accepted the exchange but returned no token" };
  } catch (error) {
    return { ok: false, detail: `npm token exchange failed: ${error?.message ?? error}` };
  }
}

/**
 * @param {object} options
 * @param {Record<string, string|undefined>} options.env
 * @param {typeof fetch} options.fetchImpl
 * @param {() => string|null} options.whoami npm user behind NODE_AUTH_TOKEN, or null
 * @param {string} options.npmVersion
 * @param {string} options.packageName
 * @param {string} [options.registry]
 * @returns {Promise<{ok: boolean, method: "trusted-publishing"|"token"|null, lines: string[]}>}
 */
export async function checkNpmPublish({ env, fetchImpl, whoami, npmVersion, packageName, registry = DEFAULT_REGISTRY }) {
  const repository = env.GITHUB_REPOSITORY || "<owner>/<repo>";
  // owner/repo/.github/workflows/release.yml@refs/heads/main
  const workflowFile = env.GITHUB_WORKFLOW_REF
    ? basename(env.GITHUB_WORKFLOW_REF.split("@")[0])
    : "release.yml";

  const trusted = await probeTrustedPublishing({ env, fetchImpl, packageName, registry });
  const npmCanExchange = atLeast(npmVersion, MIN_NPM_FOR_TRUSTED_PUBLISHING);
  if (trusted.ok && npmCanExchange) {
    return {
      ok: true,
      method: "trusted-publishing",
      lines: [`Trusted publishing: ${trusted.detail} for ${packageName}.`],
    };
  }

  const trustedLine = trusted.ok
    ? `Trusted publishing: set up, but npm ${npmVersion} cannot use it (needs ${MIN_NPM_FOR_TRUSTED_PUBLISHING} or later).`
    : `Trusted publishing: ${trusted.detail}.`;

  const user = whoami();
  if (user) {
    return {
      ok: true,
      method: "token",
      lines: [
        `Publishing as ${user} with the NPM_TOKEN secret.`,
        trustedLine,
        "Trusted publishing would remove the need for a token that expires.",
      ],
    };
  }

  return {
    ok: false,
    method: null,
    lines: [
      "npm would refuse the publish, so nothing was versioned, tagged or published.",
      trustedLine,
      "NPM_TOKEN: missing, expired or revoked (npm whoami failed).",
      "Fix one of them, then rerun this workflow. Trusted publishing, once, by an owner of the package:",
      `  npm trust github ${packageName} --repo ${repository} --file ${workflowFile} --allow-publish`,
      "Or a new granular token with publish rights:",
      `  gh secret set NPM_TOKEN --repo ${repository}`,
    ],
  };
}

const runCli = async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { name, repository } = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
  // Outside Actions, name the repository from package.json for the fixes
  const repoSlug = String(repository?.url ?? repository ?? "").match(/github\.com[/:]([^/]+\/[^/.]+)/)?.[1];
  const npm = (args) => execFileSync("npm", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const whoami = () => {
    try {
      return npm(["whoami"]) || null;
    } catch {
      return null;
    }
  };
  let npmVersion = "0.0.0";
  try {
    npmVersion = npm(["--version"]);
  } catch {
    // npm missing entirely: the version check fails, the token check too
  }
  const result = await checkNpmPublish({
    env: { ...process.env, GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY || repoSlug },
    fetchImpl: fetch,
    whoami,
    npmVersion,
    packageName: name,
    registry: process.env.npm_config_registry || DEFAULT_REGISTRY,
  });
  if (result.ok) {
    for (const line of result.lines) console.log(line);
    return 0;
  }
  const [headline, ...rest] = result.lines;
  console.log(`::error title=npm publish::${headline}`);
  for (const line of rest) console.log(line);
  return 1;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await runCli());
}
