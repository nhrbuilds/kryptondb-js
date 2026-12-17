#!/usr/bin/env node
// Run a package's tests on every Node.js version in the support matrix.
//
// `node --test` grows its own glob support across releases and Windows shells
// do not expand globs at all, so this collects the files and passes them
// explicitly.
//
//   node scripts/run-tests.mjs <directory-or-file>...

import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

const SUFFIXES = [".test.js", ".test.mjs", ".test.cjs"];

async function collect(target, out) {
  let info;
  try {
    info = await stat(target);
  } catch {
    return;
  }
  if (info.isFile()) {
    if (SUFFIXES.some((suffix) => target.endsWith(suffix))) out.push(target);
    return;
  }
  if (!info.isDirectory()) return;
  const entries = await readdir(target);
  entries.sort();
  for (const entry of entries) {
    if (entry === "node_modules") continue;
    await collect(path.join(target, entry), out);
  }
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error("usage: node scripts/run-tests.mjs <directory-or-file>...");
  process.exit(2);
}

const files = [];
for (const target of targets) await collect(target, files);
if (files.length === 0) {
  console.error(`no test files found in ${targets.join(", ")}`);
  process.exit(1);
}

const child = spawn(process.execPath, ["--test", ...files], { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
