#!/usr/bin/env node
// Check the invariants that tie an npm release to a KryptonDB release.
//
// The packages wrap one server release: a `1.2.x` package installs the
// `1.2.x` binary. Two things must hold before publishing, and one must hold
// only as a warning:
//
//   * the packages agree with each other (error);
//   * the SDK's handshake version agrees with its manifest (error);
//   * a nhrbuilds/kryptondb release tag exists for the package version
//     (error), because the installer resolves assets from that tag;
//   * the newest release is not older than the packages (error), and if it
//     is newer that is only a warning: the server may ship before the npm
//     packages are bumped, and CI must stay green in that window.
//
//   npm run version:check
//
// Set GITHUB_TOKEN to raise the GitHub API rate limit. Exit codes: 0 when the
// invariants hold, 1 when one is broken or the check cannot run.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = "nhrbuilds/kryptondb";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PACKAGES = ["packages/sdk", "packages/cli"];

function fail(message) {
  console.error(`version:check: ${message}`);
  process.exitCode = 1;
}

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(root, relativePath), "utf8"));
}

function stripV(tag) {
  return tag.startsWith("v") ? tag.slice(1) : tag;
}

function sameVersion(left, right) {
  return stripV(left) === stripV(right);
}

async function github(pathname) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "kryptondb-js-version-check" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${REPOSITORY}${pathname}`, { headers });
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error(`GitHub API answered ${response.status} for ${pathname}`);
  }
  return response.json();
}

const versions = new Map();
for (const directory of PACKAGES) {
  const manifest = await readJson(path.join(directory, "package.json"));
  versions.set(manifest.name, manifest.version);
}

const distinct = new Set(versions.values());
if (distinct.size !== 1) {
  fail(`the packages disagree: ${[...versions].map(([name, version]) => `${name}@${version}`).join(", ")}`);
  process.exit(process.exitCode);
}
const [packageVersion] = distinct;

const sdkVersion = (await readFile(path.join(root, "packages/sdk/src/version.ts"), "utf8")).match(
  /SDK_VERSION\s*=\s*"([^"]+)"/,
)?.[1];
if (sdkVersion === undefined) {
  fail("could not read SDK_VERSION from packages/sdk/src/version.ts");
  process.exit(process.exitCode);
}
if (!sameVersion(sdkVersion, packageVersion)) {
  fail(
    `the SDK reports itself as ${sdkVersion} in its handshake but its manifest says ${packageVersion}; update packages/sdk/src/version.ts`,
  );
  process.exit(process.exitCode);
}

let tag;
let newest;
try {
  const latest = await github("/releases/latest");
  newest = latest?.tag_name;
  if (typeof newest === "string" && sameVersion(newest, packageVersion)) {
    tag = newest;
  } else {
    const release = await github(`/releases/tags/v${stripV(packageVersion)}`);
    if (typeof release?.tag_name === "string") tag = release.tag_name;
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
  process.exit(process.exitCode);
}

if (tag === undefined) {
  fail(
    `${REPOSITORY} has no release tag for ${packageVersion}; the installer resolves its download from that tag, so publishing now would ship a package whose install fails`,
  );
  process.exit(process.exitCode);
}

if (typeof newest === "string" && !sameVersion(newest, packageVersion)) {
  console.warn(
    `version:check: packages ${packageVersion} match ${REPOSITORY} ${tag}, but ${newest} is newer; bump both packages when that release is meant for them`,
  );
} else {
  console.log(`version:check: packages ${packageVersion} match ${REPOSITORY} ${tag}`);
}
