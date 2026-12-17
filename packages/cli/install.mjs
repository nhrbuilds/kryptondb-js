#!/usr/bin/env node
// KryptonDB installer entry point. `npm i -g @nhrbuilds/kryptondb-cli` runs
// this as a postinstall step; it can also be run by hand:
//
//   node install.mjs [--version <tag>] [--dir <path>]
//
// The release installed defaults to this package's own version, so a pinned
// package installs the matching server. Pass `--version latest` to follow the
// newest release, and set KRYPTONDB_SKIP_DOWNLOAD=1 to leave an existing
// install alone (offline CI).

import { install, InstallError, defaultInstallDir, packageVersion } from "./lib/install.mjs";

const USAGE = `KryptonDB installer ${packageVersion()}

Usage: node install.mjs [options]

Options:
  --version <tag>  Release to install (default: this package's version, or "latest")
  --dir <path>     Install directory (default: ${defaultInstallDir()})
  --help           Show this message

Environment:
  INSTALL_BIN                 Install directory, when --dir is not given
  KRYPTONDB_SKIP_DOWNLOAD=1   Skip the download and leave an existing install alone
`;

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--version" || argument === "-v" || argument === "--dir") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new InstallError(`${argument} needs a value`);
      }
      if (argument === "--dir") options.dir = value;
      else options.version = value;
      index += 1;
    } else if (argument.startsWith("--version=")) {
      options.version = argument.slice("--version=".length);
    } else if (argument.startsWith("--dir=")) {
      options.dir = argument.slice("--dir=".length);
    } else {
      throw new InstallError(`unknown option ${argument}\n\n${USAGE}`);
    }
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  if (options.help === true) {
    process.stdout.write(USAGE);
    return;
  }
  try {
    const result = await install({
      ...(options.version === undefined ? {} : { version: options.version }),
      ...(options.dir === undefined ? {} : { dir: options.dir }),
      log: (line) => console.log(line),
    });
    if (result.skipped === true) return;
    console.log("Run: kryptondb run --port 27017 --socket /tmp/kryptondb.sock");
    console.log("Run: kryptondb run --port 27017 --socket \\\\.\\pipe\\kryptondb  (Windows)");
  } catch (error) {
    if (error instanceof InstallError) {
      console.error(`kryptondb installer: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

await main();
