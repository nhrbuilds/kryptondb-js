// Installer tests. Every network call is mocked: the fixture archives are
// built on the fly, so the tests exercise the real verification, extraction,
// and replacement code paths without touching GitHub.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";

import { extractArchive } from "../lib/archive.mjs";
import { sha256 } from "../lib/checksum.mjs";
import { install, InstallError, packageVersion } from "../lib/install.mjs";
import { createZip } from "./helpers/zip.mjs";
import { resolveTarget } from "../lib/platform.mjs";

const run = promisify(execFile);
const workspaces = [];

after(async () => {
  await Promise.all(workspaces.map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workspace() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kryptondb-cli-test-"));
  workspaces.push(directory);
  return directory;
}

async function buildFixture(directory, { format }) {
  const tree = path.join(directory, "tree");
  await mkdir(tree, { recursive: true });
  await writeFile(path.join(tree, "kryptondb"), "#!/bin/sh\necho KryptonDB 1.2.0-test\n", { mode: 0o755 });
  await writeFile(path.join(tree, "LICENSE"), "test licence text\n");
  await writeFile(path.join(tree, "NOTICE"), "test notice text\n");
  await mkdir(path.join(tree, "THIRD-PARTY-LICENSES"), { recursive: true });
  await writeFile(path.join(tree, "THIRD-PARTY-LICENSES", "crate-a.txt"), "crate a licence\n");

  if (format === "zip") {
    const archive = path.join(directory, "fixture.zip");
    await writeFile(
      archive,
      createZip([
        { path: "kryptondb.exe", contents: "MZ fake KryptonDB 1.2.0-test\n", mode: 0o100755 },
        { path: "LICENSE", contents: "test licence text\n" },
        { path: "NOTICE", contents: "test notice text\n" },
        { path: "THIRD-PARTY-LICENSES/crate-a.txt", contents: "crate a licence\n" },
      ]),
    );
    return archive;
  }
  const archive = path.join(directory, "fixture.tar.gz");
  await run("tar", ["-czf", archive, "-C", tree, "."]);
  return archive;
}

/** A fetch stand-in that answers from a URL table. */
function mockFetch(table) {
  const calls = [];
  const requests = [];
  const impl = async (url, init = {}) => {
    calls.push(url);
    requests.push({ url, headers: init.headers ?? {} });
    const entry = table[url];
    if (entry === undefined) {
      return {
        ok: false,
        status: 404,
        statusText: "Not Found",
        text: async () => "not found",
        arrayBuffer: async () => new ArrayBuffer(0),
        json: async () => ({}),
      };
    }
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => String(entry.text ?? ""),
      arrayBuffer: async () => entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength),
      json: async () => entry.json ?? {},
    };
  };
  impl.calls = calls;
  impl.requests = requests;
  return impl;
}

function releaseTable(version, target, archiveBytes) {
  const asset = `kryptondb-${version.replace(/^v/, "")}-${target.target}.${target.extension}`;
  const base = `https://github.com/nhrbuilds/kryptondb/releases/download/${version}/${asset}`;
  return {
    asset,
    table: {
      [base]: { bytes: archiveBytes },
      [`${base}.sha256`]: { text: `${sha256(archiveBytes)}  ${asset}\n` },
    },
    base,
  };
}

test("extracts a tar.gz archive", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const destination = path.join(directory, "out");
  await mkdir(destination);
  await extractArchive(archive, destination, "linux");
  assert.equal(existsSync(path.join(destination, "kryptondb")), true);
  assert.equal(existsSync(path.join(destination, "THIRD-PARTY-LICENSES", "crate-a.txt")), true);
});

test("extracts a zip archive", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "zip" });
  const destination = path.join(directory, "out");
  await mkdir(destination);
  await extractArchive(archive, destination);
  assert.equal(existsSync(path.join(destination, "kryptondb.exe")), true);
  assert.equal(existsSync(path.join(destination, "THIRD-PARTY-LICENSES", "crate-a.txt")), true);
});

test("refuses a zip entry that would be written outside the destination", async () => {
  const directory = await workspace();
  const archive = path.join(directory, "evil.zip");
  await writeFile(
    archive,
    createZip([
      { path: "kryptondb", contents: "fine\n" },
      { path: "../escaped.txt", contents: "no\n" },
    ]),
  );
  const destination = path.join(directory, "out");
  await mkdir(destination);
  await assert.rejects(extractArchive(archive, destination), /leaves the extraction directory/);
  assert.equal(existsSync(path.join(directory, "escaped.txt")), false);
});

test("installs the binary, its notices, and replaces a stale third-party directory", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const version = "v1.2.0";
  const { table, base, asset } = releaseTable(version, target, bytes);
  const fetchImpl = mockFetch(table);

  const installDir = path.join(directory, "bin");
  await mkdir(path.join(installDir, "THIRD-PARTY-LICENSES"), { recursive: true });
  await writeFile(path.join(installDir, "THIRD-PARTY-LICENSES", "stale.txt"), "old release\n");
  await writeFile(path.join(installDir, "kryptondb"), "old binary\n", { mode: 0o755 });

  const result = await install({
    version,
    dir: installDir,
    platform: "linux",
    arch: "x64",
    fetch: fetchImpl,
    env: {},
  });

  assert.equal(result.skipped, false);
  assert.equal(result.asset, asset);
  assert.equal(result.binaryPath, path.join(installDir, "kryptondb"));
  assert.match(await readFile(result.binaryPath, "utf8"), /KryptonDB 1\.2\.0-test/);
  if (process.platform !== "win32") {
    // Windows has no POSIX execute bits; the install is runnable by suffix.
    assert.equal((await stat(result.binaryPath)).mode & 0o111, 0o111);
  }
  assert.match(await readFile(path.join(installDir, "LICENSE"), "utf8"), /test licence/);
  assert.match(await readFile(path.join(installDir, "NOTICE"), "utf8"), /test notice/);
  assert.equal(existsSync(path.join(installDir, "THIRD-PARTY-LICENSES", "crate-a.txt")), true);
  assert.equal(
    existsSync(path.join(installDir, "THIRD-PARTY-LICENSES", "stale.txt")),
    false,
    "the previous release's manifest must not survive an upgrade",
  );
  assert.deepEqual(fetchImpl.calls, [base, `${base}.sha256`]);
});

test("a bare package version finds the v-prefixed release tag", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const { table } = releaseTable("v1.2.0", target, bytes);

  const result = await install({
    version: "1.2.0",
    dir: path.join(directory, "bin"),
    platform: "linux",
    arch: "x64",
    fetch: mockFetch(table),
    env: {},
  });
  assert.equal(result.version, "v1.2.0");
  assert.equal(result.asset, "kryptondb-1.2.0-linux-x86_64.tar.gz");
  assert.equal(existsSync(result.binaryPath), true);
});

test("refuses a download whose checksum does not match", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const { table, base } = releaseTable("v1.2.0", target, bytes);
  table[`${base}.sha256`] = { text: `${"0".repeat(64)}  kryptondb-1.2.0-linux-x86_64.tar.gz\n` };

  const installDir = path.join(directory, "bin");
  await assert.rejects(
    install({
      version: "v1.2.0",
      dir: installDir,
      platform: "linux",
      arch: "x64",
      fetch: mockFetch(table),
      env: {},
    }),
    InstallError,
  );
  assert.equal(existsSync(path.join(installDir, "kryptondb")), false);
});

test("refuses a malformed checksum file and a missing checksum", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");

  const malformed = releaseTable("v1.2.0", target, bytes);
  malformed.table[`${malformed.base}.sha256`] = { text: "not-a-digest\n" };
  await assert.rejects(
    install({
      version: "v1.2.0",
      dir: path.join(directory, "bin"),
      platform: "linux",
      arch: "x64",
      fetch: mockFetch(malformed.table),
      env: {},
    }),
    /no SHA-256 digest/,
  );

  const missing = releaseTable("v1.2.0", target, bytes);
  delete missing.table[`${missing.base}.sha256`];
  await assert.rejects(
    install({
      version: "v1.2.0",
      dir: path.join(directory, "bin"),
      platform: "linux",
      arch: "x64",
      fetch: mockFetch(missing.table),
      env: {},
    }),
    /could not download .*\.sha256 .*unverified/,
  );
});

test("explains a missing release asset", async () => {
  const directory = await workspace();
  const target = resolveTarget("linux", "x64");
  await assert.rejects(
    install({
      version: "v9.9.9",
      dir: path.join(directory, "bin"),
      platform: "linux",
      arch: "x64",
      fetch: mockFetch({}),
      env: {},
    }),
    (error) => {
      assert.ok(error instanceof InstallError);
      assert.match(error.message, /no asset kryptondb-9\.9\.9-linux-x86_64\.tar\.gz/);
      assert.match(error.message, /releases/);
      return true;
    },
  );
});

test("refuses an unsupported platform before any download", async () => {
  const fetchImpl = mockFetch({});
  await assert.rejects(
    install({ platform: "sunos", arch: "x64", fetch: fetchImpl, env: {}, dir: os.tmpdir() }),
    /no release binary/,
  );
  assert.deepEqual(fetchImpl.calls, []);
});

test("KRYPTONDB_SKIP_DOWNLOAD leaves an existing install alone", async () => {
  const fetchImpl = mockFetch({});
  const result = await install({
    dir: os.tmpdir(),
    platform: "linux",
    arch: "x64",
    fetch: fetchImpl,
    env: { KRYPTONDB_SKIP_DOWNLOAD: "1" },
  });
  assert.equal(result.skipped, true);
  assert.deepEqual(fetchImpl.calls, []);
});

test("a version of latest resolves through the GitHub API", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const { table } = releaseTable("v1.2.0", target, bytes);
  table["https://api.github.com/repos/nhrbuilds/kryptondb/releases/latest"] = {
    bytes: new Uint8Array(),
    json: { tag_name: "v1.2.0" },
  };
  const result = await install({
    version: "latest",
    dir: path.join(directory, "bin"),
    platform: "linux",
    arch: "x64",
    fetch: mockFetch(table),
    env: {},
  });
  assert.equal(result.version, "v1.2.0");
  assert.equal(existsSync(result.binaryPath), true);
});

const latestApi = "https://api.github.com/repos/nhrbuilds/kryptondb/releases/latest";

async function withEnv(vars, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Install `latest` against a mocked API and release, and return the fetch stub. */
async function installLatest() {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const { table } = releaseTable("v1.2.0", target, bytes);
  table[latestApi] = { bytes: new Uint8Array(), json: { tag_name: "v1.2.0" } };
  const fetchImpl = mockFetch(table);
  await install({
    version: "latest",
    dir: path.join(directory, "bin"),
    platform: "linux",
    arch: "x64",
    fetch: fetchImpl,
    env: {},
  });
  return fetchImpl;
}

function authorization(request) {
  return request.headers.Authorization;
}

test("the latest release lookup sends GITHUB_TOKEN when it is set", async () => {
  const fetchImpl = await withEnv(
    { GITHUB_TOKEN: "test-token", GH_TOKEN: undefined },
    installLatest,
  );
  const lookup = fetchImpl.requests.find((request) => request.url === latestApi);
  assert.equal(authorization(lookup), "Bearer test-token");
  assert.equal(
    fetchImpl.requests
      .filter((request) => request.url !== latestApi)
      .every((request) => authorization(request) === undefined),
    true,
    "the token must not travel with the downloads",
  );
});

test("the latest release lookup falls back to GH_TOKEN", async () => {
  const fetchImpl = await withEnv(
    { GITHUB_TOKEN: undefined, GH_TOKEN: "gh-token" },
    installLatest,
  );
  const lookup = fetchImpl.requests.find((request) => request.url === latestApi);
  assert.equal(authorization(lookup), "Bearer gh-token");
});

test("the latest release lookup sends no token when none is set", async () => {
  const fetchImpl = await withEnv(
    { GITHUB_TOKEN: undefined, GH_TOKEN: undefined },
    installLatest,
  );
  assert.equal(
    fetchImpl.requests.every((request) => authorization(request) === undefined),
    true,
  );
});

test("the default version is this package's own version", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(packageVersion(), manifest.version);
  assert.match(packageVersion(), /^\d+\.\d+\.\d+/);
});

test("a release archive without the binary is refused and the previous install survives", async () => {
  const directory = await workspace();
  // An archive shaped like a release but missing the executable.
  const tree = path.join(directory, "empty-tree");
  await mkdir(tree, { recursive: true });
  await writeFile(path.join(tree, "LICENSE"), "licence\n");
  const archive = path.join(directory, "no-binary.tar.gz");
  await run("tar", ["-czf", archive, "-C", tree, "."]);
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const { table } = releaseTable("v1.2.0", target, bytes);

  const installDir = path.join(directory, "bin");
  await mkdir(installDir, { recursive: true });
  const previous = path.join(installDir, "kryptondb");
  await writeFile(previous, "previous release\n", { mode: 0o755 });

  await assert.rejects(
    install({
      version: "v1.2.0",
      dir: installDir,
      platform: "linux",
      arch: "x64",
      fetch: mockFetch(table),
      env: {},
    }),
    (error) => {
      assert.ok(error instanceof InstallError);
      assert.match(error.message, /does not contain kryptondb/);
      return true;
    },
  );
  assert.equal(await readFile(previous, "utf8"), "previous release\n");
});

test("a failed checksum leaves the previous install untouched", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "tar.gz" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("linux", "x64");
  const { table, base } = releaseTable("v1.2.0", target, bytes);
  table[`${base}.sha256`] = { text: `${"b".repeat(64)}  kryptondb-1.2.0-linux-x86_64.tar.gz\n` };

  const installDir = path.join(directory, "bin");
  await mkdir(installDir, { recursive: true });
  const previous = path.join(installDir, "kryptondb");
  await writeFile(previous, "previous release\n", { mode: 0o755 });

  await assert.rejects(
    install({
      version: "v1.2.0",
      dir: installDir,
      platform: "linux",
      arch: "x64",
      fetch: mockFetch(table),
      env: {},
    }),
    /checksum mismatch/,
  );
  assert.equal(await readFile(previous, "utf8"), "previous release\n");
});

test("installs on the Windows asset path from a zip archive", async () => {
  const directory = await workspace();
  const archive = await buildFixture(directory, { format: "zip" });
  const bytes = new Uint8Array(await readFile(archive));
  const target = resolveTarget("win32", "x64");
  const { table, asset } = releaseTable("v1.2.0", target, bytes);

  const installDir = path.join(directory, "bin");
  const result = await install({
    version: "v1.2.0",
    dir: installDir,
    platform: "win32",
    arch: "x64",
    fetch: mockFetch(table),
    env: {},
  });
  assert.equal(asset, "kryptondb-1.2.0-windows-x86_64.zip");
  assert.equal(result.binaryPath, path.join(installDir, "kryptondb.exe"));
  assert.equal(existsSync(result.binaryPath), true);
  assert.equal(existsSync(path.join(installDir, "NOTICE")), true);
  assert.equal(existsSync(path.join(installDir, "THIRD-PARTY-LICENSES", "crate-a.txt")), true);
});

const hasPython = await import("node:child_process").then(
  ({ spawnSync }) => spawnSync("python3", ["-c", "import tarfile"], { stdio: "ignore" }).status === 0,
);

test("a tar entry that escapes the destination cannot be written", { skip: !hasPython }, async () => {
  const directory = await workspace();
  const archive = path.join(directory, "evil.tar.gz");
  await run("python3", [
    "-c",
    [
      "import io, sys, tarfile",
      "out = sys.argv[1]",
      "with tarfile.open(out, 'w:gz') as tf:",
      "    for name in ('../escaped.txt', '/tmp/escaped-absolute.txt'):",
      "        data = bytes('nope', 'ascii')",
      "        info = tarfile.TarInfo(name)",
      "        info.size = len(data)",
      "        tf.addfile(info, io.BytesIO(data))",
    ].join("\n"),
    archive,
  ]);
  const destination = path.join(directory, "out");
  await mkdir(destination);
  let extractionError;
  try {
    await extractArchive(archive, destination);
  } catch (error) {
    extractionError = error;
  }
  assert.equal(existsSync(path.join(directory, "escaped.txt")), false, "nothing may land beside the destination");
  assert.equal(existsSync("/tmp/escaped-absolute.txt"), false, "nothing may land at an absolute path");
  // The system tar refuses such an entry; if it ever stops refusing, this
  // test starts failing and the extractor needs the zip reader's guard.
  assert.ok(extractionError !== undefined, "the extractor must refuse a traversing archive");
});
