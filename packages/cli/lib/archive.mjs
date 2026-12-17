// Archive extraction.
//
// A .tar.gz is unpacked with the tar every supported platform ships (Windows
// 10 and later include bsdtar). The path-safety guarantee for a tar archive is
// therefore the platform tar's: GNU tar and bsdtar both refuse an entry that
// escapes the destination or writes through a symlink, and the installer
// extracts only an archive whose SHA-256 matched the release's published
// digest. A .zip is read here instead, so its entries are validated by
// lib/unzip.mjs (`safeJoin`) on every platform.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";

import { ExtractionError } from "./errors.mjs";
import { extractZip } from "./unzip.mjs";

export { ExtractionError };

const run = promisify(execFile);

/**
 * Extract `archive` into `destination`, which must already exist.
 */
export async function extractArchive(archive, destination) {
  if (archive.endsWith(".zip")) {
    const bytes = await fs.readFile(archive);
    await extractZip(bytes, destination);
    return;
  }
  try {
    await run("tar", ["-xzf", archive, "-C", destination]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ExtractionError(`could not extract ${archive}: ${detail}`, { cause: error });
  }
}
