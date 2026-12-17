// Windows code paths, exercised on every host: the functions that decide an
// install location, a binary name, and a lookup are pure, so passing win32
// with a fake environment tests them everywhere. The CI matrix runs Windows
// too, where the same tests run against the real platform.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { binaryName, defaultInstallDir } from "../lib/install.mjs";
import { candidateDirectories, locateBinary } from "../lib/locate.mjs";

const directories = [];
after(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

async function tempDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kryptondb-win-"));
  directories.push(directory);
  return directory;
}

test("the binary carries .exe on Windows only", () => {
  assert.equal(binaryName("win32"), "kryptondb.exe");
  assert.equal(binaryName("linux"), "kryptondb");
  assert.equal(binaryName("darwin"), "kryptondb");
});

test("the default Windows install directory is under LOCALAPPDATA", () => {
  const directory = defaultInstallDir({ LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local" }, "win32");
  assert.equal(directory, path.join("C:\\Users\\ada\\AppData\\Local", "kryptondb", "bin"));
});

test("without LOCALAPPDATA the Windows directory falls back to USERPROFILE", () => {
  const directory = defaultInstallDir({ USERPROFILE: "C:\\Users\\ada" }, "win32");
  assert.equal(directory, path.join("C:\\Users\\ada", "AppData", "Local", "kryptondb", "bin"));
});

test("INSTALL_BIN wins over the platform default", () => {
  const directory = defaultInstallDir({ INSTALL_BIN: "/opt/kryptondb/bin", HOME: "/home/ada" }, "linux");
  assert.equal(directory, path.resolve("/opt/kryptondb/bin"));
  // The platform does not matter once INSTALL_BIN is set.
  assert.equal(
    defaultInstallDir({ INSTALL_BIN: "/opt/kryptondb/bin", HOME: "/home/ada" }, "win32"),
    path.resolve("/opt/kryptondb/bin"),
  );
});

test("POSIX installs go to ~/.local/bin", () => {
  // The function builds its path with the host's path module, so the
  // expectation does too: on Windows the separator is a backslash.
  assert.equal(defaultInstallDir({ HOME: "/home/ada" }, "linux"), path.join("/home/ada", ".local", "bin"));
  assert.equal(defaultInstallDir({ HOME: "/Users/ada" }, "darwin"), path.join("/Users/ada", ".local", "bin"));
});

test("the Windows search order covers LOCALAPPDATA and ~/.kryptondb/bin", () => {
  const directories = candidateDirectories(
    { LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local", HOME: "C:\\Users\\ada" },
    "win32",
  );
  assert.equal(directories[0], path.join("C:\\Users\\ada\\AppData\\Local", "kryptondb", "bin"));
  assert.ok(directories.includes(path.join("C:\\Users\\ada", ".kryptondb", "bin")));
  assert.ok(directories.includes(path.join("C:\\Users\\ada\\AppData\\Local", "kryptondb")));
});

test("INSTALL_BIN leads the search order", () => {
  const directories = candidateDirectories(
    { INSTALL_BIN: "C:\\tools\\bin", HOME: "C:\\Users\\ada" },
    "win32",
  );
  assert.equal(directories[0], path.resolve("C:\\tools\\bin"));
});

test("locateBinary finds an installed kryptondb.exe on Windows", async () => {
  const directory = await tempDirectory();
  const bin = path.join(directory, "bin");
  await mkdir(bin, { recursive: true });
  const binary = path.join(bin, "kryptondb.exe");
  await writeFile(binary, "MZ fake binary");
  const found = locateBinary({ INSTALL_BIN: bin, HOME: directory }, "win32");
  assert.equal(found, binary);
});

test("locateBinary ignores a kryptondb.exe that is not where Windows looks", async () => {
  const directory = await tempDirectory();
  await writeFile(path.join(directory, "kryptondb.exe"), "MZ fake binary");
  assert.equal(locateBinary({ HOME: directory, LOCALAPPDATA: path.join(directory, "none") }, "win32"), undefined);
});
