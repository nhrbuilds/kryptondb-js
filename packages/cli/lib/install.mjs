// The KryptonDB installer: download the matching release archive, verify its
// published checksum, and place the binary and its notices in the install
// directory. Nothing in the archive runs before it has been verified.

import { existsSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { extractArchive } from "./archive.mjs";
import { ChecksumError, parseChecksum, verifyChecksum } from "./checksum.mjs";
import { InstallError } from "./errors.mjs";
import {
  UnsupportedPlatformError,
  archiveName,
  releaseUrl,
  resolveTarget,
  stripV,
} from "./platform.mjs";

export const REPOSITORY = "nhrbuilds/kryptondb";

/** The environment variable that turns a download off (offline CI). */
export const SKIP_DOWNLOAD_ENV = "KRYPTONDB_SKIP_DOWNLOAD";

export { InstallError };

/** The version of this npm package, which is the release it installs. */
export function packageVersion() {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return manifest.version;
}

/**
 * Where the binary is installed: `--dir`, then `INSTALL_BIN`, then the
 * platform's per-user binary directory.
 */
export function defaultInstallDir(env = process.env, platform = process.platform) {
  if (env.INSTALL_BIN !== undefined && env.INSTALL_BIN.length > 0) return path.resolve(env.INSTALL_BIN);
  if (platform === "win32") {
    const base = env.LOCALAPPDATA ?? path.join(env.USERPROFILE ?? os.homedir(), "AppData", "Local");
    return path.join(base, "kryptondb", "bin");
  }
  return path.join(env.HOME ?? os.homedir(), ".local", "bin");
}

/** The binary's file name on this platform. */
export function binaryName(platform = process.platform) {
  return platform === "win32" ? "kryptondb.exe" : "kryptondb";
}

/**
 * Install KryptonDB.
 *
 * @param {object} [options]
 * @param {string} [options.version]  Release tag; defaults to this package's version.
 * @param {string} [options.dir]      Install directory.
 * @param {string} [options.platform] Defaults to `process.platform`.
 * @param {string} [options.arch]     Defaults to `process.arch`.
 * @param {typeof fetch} [options.fetch] Network implementation (injectable for tests).
 * @param {NodeJS.ProcessEnv} [options.env] Environment to read.
 * @param {(line: string) => void} [options.log] Progress sink.
 */
export async function install(options = {}) {
  const {
    dir,
    platform = process.platform,
    arch = process.arch,
    fetch: fetchImpl = globalThis.fetch,
    env = process.env,
    log = () => {},
  } = options;

  const installDir = dir === undefined ? defaultInstallDir(env, platform) : path.resolve(dir);
  if (env[SKIP_DOWNLOAD_ENV] !== undefined && env[SKIP_DOWNLOAD_ENV] !== "") {
    log(`${SKIP_DOWNLOAD_ENV} is set: skipping the KryptonDB download`);
    return { skipped: true, installDir, binaryPath: path.join(installDir, binaryName(platform)) };
  }

  let target;
  try {
    target = resolveTarget(platform, arch);
  } catch (error) {
    if (error instanceof UnsupportedPlatformError) throw new InstallError(error.message);
    throw error;
  }

  let version = options.version;
  if (version === undefined) version = packageVersion();
  if (version === "latest") {
    version = await latestReleaseTag(fetchImpl);
    log(`latest release is ${version}`);
  }
  if (typeof version !== "string" || version.length === 0) {
    throw new InstallError("could not determine which KryptonDB release to install");
  }

  log(`installing KryptonDB ${stripV(version)} (${target.target})`);

  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), "kryptondb-install-"));
  try {
    const release = await fetchRelease(fetchImpl, version, target);
    const { asset, url, bytes } = release;
    version = release.version;
    const archive = path.join(workdir, asset);
    log(`fetch ${url}.sha256`);
    const checksumText = await downloadText(fetchImpl, `${url}.sha256`, `${asset}.sha256`);
    let expected;
    try {
      expected = parseChecksum(checksumText, asset);
    } catch (error) {
      if (error instanceof ChecksumError) throw new InstallError(error.message);
      throw error;
    }
    verifyChecksum(bytes, expected, asset);
    log(`checksum ok (${expected})`);
    await fs.writeFile(archive, bytes);

    const extracted = path.join(workdir, "extracted");
    await fs.mkdir(extracted, { recursive: true });
    await extractArchive(archive, extracted);

    const binary = await findFile(extracted, binaryName(platform));
    if (binary === undefined) {
      throw new InstallError(
        `the ${asset} archive does not contain ${binaryName(platform)}; the release archive is malformed`,
      );
    }

    await fs.mkdir(installDir, { recursive: true });
    const binaryPath = path.join(installDir, binaryName(platform));
    await replaceFile(binary, binaryPath, 0o755);
    log(`installed ${binaryPath}`);

    for (const notice of ["LICENSE", "NOTICE"]) {
      const source = path.join(extracted, notice);
      if (existsSync(source)) await replaceFile(source, path.join(installDir, notice));
    }
    await replaceDirectory(path.join(extracted, "THIRD-PARTY-LICENSES"), path.join(installDir, "THIRD-PARTY-LICENSES"), log);

    return { skipped: false, installDir, binaryPath, version, asset, checksum: expected };
  } finally {
    await fs.rm(workdir, { recursive: true, force: true });
  }
}

/**
 * Download the archive for one version. Release tags are published with a
 * leading `v` (`v1.2.0`), while the packages carry the bare version, so both
 * spellings are tried before giving up.
 */
async function fetchRelease(fetchImpl, version, target) {
  const tags = version.startsWith("v") ? [version, version.slice(1)] : [version, `v${version}`];
  const attempted = [];
  for (const tag of tags) {
    const asset = archiveName(tag, target);
    const url = releaseUrl(REPOSITORY, tag, asset);
    const bytes = await download(fetchImpl, url, asset, target, { allowMissing: true });
    if (bytes !== undefined) return { version: tag, asset, url, bytes };
    attempted.push(tag);
  }
  const asset = archiveName(version, target);
  throw new InstallError(
    `release ${attempted.join(" or ")} has no asset ${asset} for ${target.target}; check that the release exists at https://github.com/${REPOSITORY}/releases`,
  );
}

async function latestReleaseTag(fetchImpl) {
  const headers = { Accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token !== undefined && token.length > 0) headers.Authorization = `Bearer ${token}`;
  const response = await fetchImpl(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, {
    headers,
  });
  if (!response.ok) {
    throw new InstallError(`GitHub API answered ${response.status} while resolving the latest release`);
  }
  const body = await response.json();
  if (typeof body.tag_name !== "string") {
    throw new InstallError("GitHub API returned no tag_name for the latest release");
  }
  return body.tag_name;
}

async function download(fetchImpl, url, asset, target, options = {}) {
  let response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    throw new InstallError(
      `could not download ${asset}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (response.status === 404 && options.allowMissing === true) return undefined;
  if (!response.ok) {
    throw new InstallError(
      `download of ${asset} for ${target.target} failed with HTTP ${response.status}; check that the release exists at https://github.com/${REPOSITORY}/releases`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function downloadText(fetchImpl, url, label) {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new InstallError(
      `could not download ${label} (HTTP ${response.status}); refusing to install an unverified binary`,
    );
  }
  return response.text();
}

/** The first file with this name anywhere in `directory`. */
export async function findFile(directory, name) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const found = await findFile(candidate, name);
      if (found !== undefined) return found;
    } else if (entry.isFile() && entry.name === name) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Copy `source` beside `destination` under a temporary name and rename it
 * into place, so a reader never sees a half-written binary or notice, and a
 * failed copy leaves the previous install untouched.
 */
async function replaceFile(source, destination, mode) {
  const temporary = `${destination}.new-${process.pid}`;
  await fs.copyFile(source, temporary);
  if (mode !== undefined) await fs.chmod(temporary, mode);
  await fs.rename(temporary, destination);
}

/**
 * Replace a directory in the install location wholesale. An upgrade must not
 * leave the previous release's third-party manifest beside a new binary, so
 * the old directory is swapped out rather than merged into.
 */
async function replaceDirectory(source, destination, log) {
  const exists = existsSync(source);
  const stale = existsSync(destination);
  if (!exists) {
    if (stale) {
      await fs.rm(destination, { recursive: true, force: true });
      log(`removed the previous ${path.basename(destination)} directory`);
    }
    return;
  }
  const staged = `${destination}.new-${process.pid}`;
  const previous = `${destination}.old-${process.pid}`;
  await fs.rm(staged, { recursive: true, force: true });
  await fs.cp(source, staged, { recursive: true });
  if (stale) await fs.rename(destination, previous);
  await fs.rename(staged, destination);
  await fs.rm(previous, { recursive: true, force: true });
}
