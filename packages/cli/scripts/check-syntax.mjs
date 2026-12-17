#!/usr/bin/env node
// Parse every JavaScript module this package ships. `node --check` does not
// expand globs and a hand-written file list drifts, so the files are found
// the same way npm finds them.

import { spawnSync } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const targets = [path.join(packageRoot, "install.mjs"), path.join(packageRoot, "lib"), path.join(packageRoot, "scripts")];

async function collect(target, out) {
  const info = await stat(target);
  if (info.isFile()) {
    if (target.endsWith(".mjs") || target.endsWith(".js")) out.push(target);
    return;
  }
  for (const entry of await readdir(target)) {
    if (entry === "check-syntax.mjs") continue;
    await collect(path.join(target, entry), out);
  }
}

const files = [];
for (const target of targets) await collect(target, files);

const failures = [];
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) failures.push(`${path.relative(packageRoot, file)}: ${result.stderr.trim()}`);
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`parsed ${files.length} modules`);
