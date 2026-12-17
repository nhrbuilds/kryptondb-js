// The repository's licence and notice must travel inside every tarball, and
// npm only includes files that sit in the package directory. These tests make
// the copies diff-proof: editing the root files without refreshing the
// package copies fails here rather than at publish time.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const cliRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repositoryRoot = path.dirname(path.dirname(cliRoot));

for (const packageName of ["sdk", "cli"]) {
  for (const file of ["LICENSE", "NOTICE"]) {
    test(`packages/${packageName}/${file} matches the repository's ${file}`, async () => {
      const source = await readFile(path.join(repositoryRoot, file), "utf8");
      const copy = await readFile(path.join(repositoryRoot, "packages", packageName, file), "utf8");
      assert.equal(copy, source);
    });
  }
}

test("both manifests list the licence and notice for packing", async () => {
  for (const packageName of ["sdk", "cli"]) {
    const manifest = JSON.parse(
      await readFile(path.join(repositoryRoot, "packages", packageName, "package.json"), "utf8"),
    );
    assert.ok(manifest.files.includes("LICENSE"), `${packageName} files`);
    assert.ok(manifest.files.includes("NOTICE"), `${packageName} files`);
    assert.deepEqual(manifest.publishConfig, { access: "public" }, `${packageName} publishConfig`);
  }
});

test("the two packages carry one version", async () => {
  const versions = await Promise.all(
    ["sdk", "cli"].map(async (packageName) =>
      JSON.parse(
        await readFile(path.join(repositoryRoot, "packages", packageName, "package.json"), "utf8"),
      ).version,
    ),
  );
  assert.equal(versions[0], versions[1]);
});
