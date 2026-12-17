#!/usr/bin/env node
// The `kryptondb` command: run the installed binary, installing it first when
// this package's postinstall step was skipped (--ignore-scripts, a cache
// restore, or a global install with downloads disabled).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defaultInstallDir, install, packageVersion } from "../lib/install.mjs";
import { locateBinary, candidateDirectories } from "../lib/locate.mjs";

function fail(message) {
  console.error(`kryptondb: ${message}`);
  process.exitCode = 1;
}

async function resolveBinary() {
  const fromEnv = process.env.KRYPTONDB_BIN;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    if (existsSync(fromEnv)) return fromEnv;
    throw new Error(`KRYPTONDB_BIN points at ${fromEnv}, which does not exist`);
  }
  const existing = locateBinary();
  if (existing !== undefined) return existing;

  if (process.env.KRYPTONDB_SKIP_DOWNLOAD !== undefined && process.env.KRYPTONDB_SKIP_DOWNLOAD !== "") {
    throw new Error(
      `no KryptonDB binary found and KRYPTONDB_SKIP_DOWNLOAD is set; looked in ${candidateDirectories().join(", ")}`,
    );
  }

  const result = await install({ log: (line) => console.error(`kryptondb: ${line}`) });
  if (result.skipped === true) {
    throw new Error(`no KryptonDB binary found; looked in ${candidateDirectories().join(", ")}`);
  }
  if (!existsSync(result.binaryPath)) {
    throw new Error(`the installer reported ${result.binaryPath}, which does not exist`);
  }
  return result.binaryPath;
}

function run(binary, args) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: "inherit" });
    child.on("error", (error) => {
      fail(`could not run ${binary}: ${error.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      if (signal !== null) {
        // Re-raise the signal so a shell sees the same termination.
        process.kill(process.pid, signal);
        resolve(1);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--cli-version" || args[0] === "--wrapper-version")) {
    console.log(packageVersion());
    return;
  }
  let binary;
  try {
    binary = await resolveBinary();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    const installer = fileURLToPath(new URL("../install.mjs", import.meta.url));
    console.error(
      `Install it with: npm i -g @nhrbuilds/kryptondb-cli   (or run: node ${installer} --dir ${defaultInstallDir()})`,
    );
    return;
  }
  process.exitCode = await run(binary, args);
}

await main();
