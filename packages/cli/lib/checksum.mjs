// Checksum parsing and verification. The installer refuses to execute
// anything it cannot tie to the release's published SHA-256.

import { createHash } from "node:crypto";

import { InstallError } from "./errors.mjs";

/** A checksum that cannot be read or does not match the download. */
export class ChecksumError extends InstallError {
  constructor(message) {
    super(message);
    this.name = "ChecksumError";
  }
}

/**
 * Read the digest out of a `<asset>.sha256` file. The file is either the
 * `sha256sum` format (`<hex>  <name>`) or a bare digest; anything else is
 * refused rather than guessed at.
 */
export function parseChecksum(text, assetName) {
  const trimmed = String(text).trim();
  if (trimmed.length === 0) {
    throw new ChecksumError(`the checksum file for ${assetName} is empty`);
  }
  const [digest] = trimmed.split(/\s+/);
  const parsed = digest?.toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(parsed)) {
    throw new ChecksumError(`the checksum file for ${assetName} holds no SHA-256 digest`);
  }
  return parsed;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Throw when `bytes` does not hash to `expected`. */
export function verifyChecksum(bytes, expected, assetName) {
  const actual = sha256(bytes);
  if (actual !== expected) {
    throw new ChecksumError(
      `checksum mismatch for ${assetName}: the release says ${expected}, the download hashes to ${actual}; refusing to install it`,
    );
  }
  return actual;
}
