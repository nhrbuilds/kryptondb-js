import assert from "node:assert/strict";
import { test } from "node:test";

import { ChecksumError, parseChecksum, sha256, verifyChecksum } from "../lib/checksum.mjs";

const ASSET = "kryptondb-1.2.0-linux-x86_64.tar.gz";
const DIGEST = "79603e5ede020daaa431c20c7ed3436abac7cca1724277718000d9c74a83a106";

test("reads the sha256sum format and a bare digest", () => {
  assert.equal(parseChecksum(`${DIGEST}  ${ASSET}\n`, ASSET), DIGEST);
  assert.equal(parseChecksum(`${DIGEST}\n`, ASSET), DIGEST);
  assert.equal(parseChecksum(`  ${DIGEST.toUpperCase()}  ${ASSET}  `, ASSET), DIGEST);
});

test("refuses a checksum file without a digest", () => {
  assert.throws(() => parseChecksum("", ASSET), ChecksumError);
  assert.throws(() => parseChecksum("   \n", ASSET), ChecksumError);
  assert.throws(() => parseChecksum(`${ASSET}\n`, ASSET), ChecksumError);
  assert.throws(() => parseChecksum("abc123  file", ASSET), ChecksumError);
  assert.throws(() => parseChecksum(`${DIGEST}zz  ${ASSET}`, ASSET), ChecksumError);
});

test("verifies bytes against the digest and refuses a mismatch", () => {
  const bytes = new TextEncoder().encode("kryptondb payload");
  const digest = sha256(bytes);
  assert.equal(verifyChecksum(bytes, digest, ASSET), digest);
  assert.throws(() => verifyChecksum(bytes, DIGEST, ASSET), ChecksumError);
  assert.throws(() => verifyChecksum(bytes, DIGEST, ASSET), /refusing to install/);
});

test("a tampered archive cannot pass verification", () => {
  const original = new TextEncoder().encode("kryptondb 1.2.0");
  const tampered = new TextEncoder().encode("kryptondb 1.2.0 evil");
  const digest = sha256(original);
  assert.throws(() => verifyChecksum(tampered, digest, ASSET), ChecksumError);
});
