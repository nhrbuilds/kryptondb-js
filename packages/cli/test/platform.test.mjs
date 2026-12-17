import assert from "node:assert/strict";
import { test } from "node:test";

import {
  archiveName,
  releaseArch,
  releaseUrl,
  resolveTarget,
  stripV,
  UnsupportedPlatformError,
} from "../lib/platform.mjs";

test("maps every supported platform to its release target", () => {
  assert.deepEqual(resolveTarget("linux", "x64"), {
    os: "linux",
    arch: "x86_64",
    target: "linux-x86_64",
    extension: "tar.gz",
  });
  assert.deepEqual(resolveTarget("linux", "arm64"), {
    os: "linux",
    arch: "aarch64",
    target: "linux-aarch64",
    extension: "tar.gz",
  });
  assert.deepEqual(resolveTarget("darwin", "x64"), {
    os: "darwin",
    arch: "x86_64",
    target: "darwin-x86_64",
    extension: "tar.gz",
  });
  assert.deepEqual(resolveTarget("darwin", "arm64"), {
    os: "darwin",
    arch: "aarch64",
    target: "darwin-aarch64",
    extension: "tar.gz",
  });
  assert.deepEqual(resolveTarget("win32", "x64"), {
    os: "windows",
    arch: "x86_64",
    target: "windows-x86_64",
    extension: "zip",
  });
  assert.deepEqual(resolveTarget("win32", "arm64"), {
    os: "windows",
    arch: "aarch64",
    target: "windows-aarch64",
    extension: "zip",
  });
});

test("refuses a platform the release does not build for", () => {
  for (const [platform, arch] of [
    ["freebsd", "x64"],
    ["sunos", "x64"],
    ["linux", "ia32"],
    ["win32", "ia32"],
    ["linux", "ppc64"],
  ]) {
    assert.throws(() => resolveTarget(platform, arch), UnsupportedPlatformError);
    assert.throws(() => resolveTarget(platform, arch), /no release binary/);
  }
});

test("names the asset the way the release publishes it", () => {
  const target = resolveTarget("linux", "x64");
  assert.equal(archiveName("1.2.0", target), "kryptondb-1.2.0-linux-x86_64.tar.gz");
  assert.equal(archiveName("v1.2.0", target), "kryptondb-1.2.0-linux-x86_64.tar.gz");
  assert.equal(
    archiveName("v1.2.0", resolveTarget("win32", "arm64")),
    "kryptondb-1.2.0-windows-aarch64.zip",
  );
});

test("builds the release download URL", () => {
  assert.equal(
    releaseUrl("nhrbuilds/kryptondb", "v1.2.0", "kryptondb-1.2.0-linux-x86_64.tar.gz"),
    "https://github.com/nhrbuilds/kryptondb/releases/download/v1.2.0/kryptondb-1.2.0-linux-x86_64.tar.gz",
  );
});

test("spelling helpers", () => {
  assert.equal(releaseArch("x64"), "x86_64");
  assert.equal(releaseArch("arm64"), "aarch64");
  assert.equal(releaseArch("riscv64"), undefined);
  assert.equal(stripV("v1.2.0"), "1.2.0");
  assert.equal(stripV("1.2.0"), "1.2.0");
});
