// Where a previously installed KryptonDB binary can be found.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { binaryName, defaultInstallDir } from "./install.mjs";

/** Directories to search, most specific first. */
export function candidateDirectories(env = process.env, platform = process.platform) {
  const directories = [];
  if (env.INSTALL_BIN !== undefined && env.INSTALL_BIN.length > 0) {
    directories.push(path.resolve(env.INSTALL_BIN));
  }
  directories.push(defaultInstallDir(env, platform));
  directories.push(path.join(env.HOME ?? os.homedir(), ".kryptondb", "bin"));
  if (platform === "win32" && env.LOCALAPPDATA !== undefined) {
    directories.push(path.join(env.LOCALAPPDATA, "kryptondb"));
  }
  return [...new Set(directories)];
}

/** The first installed binary, or undefined when there is none. */
export function locateBinary(env = process.env, platform = process.platform) {
  for (const directory of candidateDirectories(env, platform)) {
    const candidate = path.join(directory, binaryName(platform));
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}
