// version:check is the guard that stops a package from being published against
// a server release that does not exist. These tests drive it with a stubbed
// GitHub API, so they prove both halves of the contract: a broken invariant
// fails, and an API that cannot be consulted fails too rather than passing
// silently.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

const run = promisify(execFile);
const cliRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = path.dirname(path.dirname(cliRoot));
// The child imports the script, so the path must be a file: URL: Windows
// rejects a bare absolute path such as `D:\...` with
// ERR_UNSUPPORTED_ESM_URL_SCHEME.
const script = pathToFileURL(path.join(repositoryRoot, "scripts", "version-check.mjs")).href;

/** Run the checker with `fetch` replaced by `respond`; retries do not sleep. */
async function check(respond) {
  const source = `
    globalThis.fetch = ${respond};
    await import(${JSON.stringify(script)});
  `;
  try {
    const { stdout, stderr } = await run(process.execPath, ["--input-type=module", "-e", source], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        GITHUB_TOKEN: "",
        VERSION_CHECK_RETRIES: "2",
        VERSION_CHECK_RETRY_DELAY_MS: "0",
      },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

/** The newest release is the package's release. */
const matching = `async () => ({ status: 200, ok: true, headers: new Headers(),
  json: async () => ({ tag_name: "v1.2.0" }) })`;

/** The newest release is ahead of the packages, but the tag exists. */
const newer = `async (url) => ({ status: 200, ok: true, headers: new Headers(),
  json: async () => ({ tag_name: url.includes("/releases/latest") ? "v1.3.0" : "v1.2.0" }) })`;

test("a matching release tag passes", async () => {
  const result = await check(matching);
  assert.equal(result.code, 0);
  assert.match(result.stdout + result.stderr, /packages 1\.2\.0 match .*v1\.2\.0/);
});

test("a rate limit fails the check instead of passing it", async () => {
  const result = await check(`async () => ({ status: 403, ok: false, headers: new Headers() })`);
  assert.equal(result.code, 1, "an unverifiable tag must not pass");
  assert.match(result.stderr, /rate limit/);
  assert.match(result.stderr, /could not run/);
});

test("an unreachable API fails the check", async () => {
  const result = await check(`async () => { throw new TypeError("fetch failed"); }`);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /could not be reached/);
  assert.match(result.stderr, /could not run/);
});

test("a transient failure is retried before giving up", async () => {
  const flaky = `(() => {
    let calls = 0;
    return async (url) => {
      calls += 1;
      if (calls === 1) return { status: 503, ok: false, headers: new Headers() };
      return { status: 200, ok: true, headers: new Headers(), json: async () => ({ tag_name: "v1.2.0" }) };
    };
  })()`;
  const result = await check(flaky);
  assert.equal(result.code, 0);
  assert.match(result.stdout + result.stderr, /packages 1\.2\.0 match .*v1\.2\.0/);
});

test("no release tag for the package version fails", async () => {
  const result = await check(`async () => ({ status: 404, ok: false, headers: new Headers() })`);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /no release tag for 1\.2\.0/);
});

test("a newer release than the packages only warns", async () => {
  const result = await check(newer);
  assert.equal(result.code, 0);
  assert.match(result.stderr, /v1\.3\.0 is newer/);
});
