// The `kryptondb` command in front of the installed binary.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const directories = [];
const shim = fileURLToPath(new URL("../scripts/kryptondb.js", import.meta.url));

after(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

async function binaryDirectory(body) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kryptondb-shim-test-"));
  directories.push(directory);
  const binary = path.join(directory, "kryptondb");
  await writeFile(binary, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return directory;
}

function shimEnv(directory) {
  return {
    ...process.env,
    INSTALL_BIN: directory,
    KRYPTONDB_BIN: "",
    KRYPTONDB_SKIP_DOWNLOAD: "",
    HOME: directory,
    LOCALAPPDATA: "",
  };
}

test("forwards --version to the installed binary", { skip: process.platform === "win32" }, async () => {
  const directory = await binaryDirectory('echo "KryptonDB 1.2.0"');
  const { stdout } = await run(process.execPath, [shim, "--version"], { env: shimEnv(directory) });
  assert.match(stdout, /KryptonDB 1\.2\.0/);
});

test("forwards arguments and the exit code", { skip: process.platform === "win32" }, async () => {
  const directory = await binaryDirectory('echo "args:$@"; exit 7');
  await assert.rejects(run(process.execPath, [shim, "run", "--port", "0"], { env: shimEnv(directory) }), (error) => {
    assert.equal(error.code, 7);
    assert.match(error.stdout, /args:run --port 0/);
    return true;
  });
});

test("explains what to do when no binary is installed", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kryptondb-shim-empty-"));
  directories.push(directory);
  await assert.rejects(
    run(process.execPath, [shim, "--version"], {
      env: { ...shimEnv(directory), KRYPTONDB_SKIP_DOWNLOAD: "1" },
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /no KryptonDB binary found/);
      assert.match(error.stderr, /npm i -g @nhrbuilds\/kryptondb-cli/);
      // The recovery hint must name a path that exists on this machine.
      const hint = error.stderr.match(/node (\S+install\.mjs)/)?.[1];
      assert.ok(hint !== undefined, "the hint should name install.mjs");
      assert.equal(existsSync(hint), true, `the hinted installer path does not exist: ${hint}`);
      return true;
    },
  );
});

test("reports its own version without touching a binary", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kryptondb-shim-version-"));
  directories.push(directory);
  const { stdout } = await run(process.execPath, [shim, "--wrapper-version"], {
    env: { ...shimEnv(directory), KRYPTONDB_SKIP_DOWNLOAD: "1" },
  });
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(stdout.trim(), manifest.version);
});
