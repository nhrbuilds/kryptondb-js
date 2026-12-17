#!/usr/bin/env node
// Assert what the packed tarballs must contain, after `npm pack` has written
// them. Apache-2.0 requires the licence to travel with a package, and npm only
// packs a LICENSE that sits in the package directory, so a missing copy is a
// publishing defect rather than a cosmetic one.
//
//   node scripts/check-tarballs.mjs [tarball ...]
//
// Lists each archive with the platform's `tar` and checks the entries below.

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const cwd = process.cwd();

const REQUIRED = [
  {
    package: "@nhrbuilds/kryptondb",
    pattern: /^nhrbuilds-kryptondb-\d[\w.-]*\.tgz$/,
    entries: [
      "package/LICENSE",
      "package/NOTICE",
      "package/package.json",
      "package/dist/index.js",
      "package/dist/index.d.ts",
    ],
  },
  {
    package: "@nhrbuilds/kryptondb-cli",
    pattern: /^nhrbuilds-kryptondb-cli-\d[\w.-]*\.tgz$/,
    entries: [
      "package/LICENSE",
      "package/NOTICE",
      "package/package.json",
      "package/install.mjs",
      "package/scripts/kryptondb.js",
      "package/lib/install.mjs",
    ],
  },
];

async function listArchive(file) {
  const { stdout } = await run("tar", ["-tzf", file], { maxBuffer: 64 * 1024 * 1024 });
  return new Set(stdout.split(/\r?\n/).filter((line) => line.length > 0));
}

const explicit = process.argv.slice(2);
const files = explicit.length > 0 ? explicit : (await readdir(cwd)).filter((name) => name.endsWith(".tgz"));

const failures = [];
for (const target of REQUIRED) {
  const file = files.find((candidate) => target.pattern.test(candidate));
  if (file === undefined) {
    failures.push(`no ${target.package} tarball found (run npm pack first)`);
    continue;
  }
  const entries = await listArchive(path.join(cwd, file));
  for (const entry of target.entries) {
    if (!entries.has(entry)) failures.push(`${file} is missing ${entry}`);
  }
  // A package must not ship its tests or intermediate build output.
  for (const entry of entries) {
    if (entry.startsWith("package/.tmp-test/") || entry.includes("/test/")) {
      failures.push(`${file} ships build or test output: ${entry}`);
    }
  }
  console.log(`${file}: ${entries.size} entries, ${target.entries.length} required entries present`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`tarball check: ${failure}`);
  process.exit(1);
}
