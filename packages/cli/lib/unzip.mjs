// A zip extractor. The Windows release asset is a .zip, and shelling out to
// PowerShell or `unzip` makes the install depend on how those tools treat
// archive entries and paths, so the archive is read here instead: the central
// directory is parsed, stored entries are copied, and deflated entries are
// inflated. Entries that would land outside the destination are refused.

import { inflateRawSync } from "node:zlib";
import { promises as fs } from "node:fs";
import path from "node:path";

import { ExtractionError } from "./errors.mjs";

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const ZIP64_SENTINEL = 0xffffffff;

function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 66_000);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  return -1;
}

/** Parse the central directory into `{ name, method, compressedSize, offset }`. */
export function readZipDirectory(buffer) {
  if (buffer.length < 22) throw new ExtractionError("zip archive is too short to hold a directory");
  const end = findEndOfCentralDirectory(buffer);
  if (end < 0) throw new ExtractionError("zip archive has no end-of-central-directory record");

  const entries = buffer.readUInt16LE(end + 10);
  const directorySize = buffer.readUInt32LE(end + 12);
  const directoryOffset = buffer.readUInt32LE(end + 16);
  if (directoryOffset === ZIP64_SENTINEL || directorySize === ZIP64_SENTINEL) {
    throw new ExtractionError("zip64 archives are not supported; use the .tar.gz release asset");
  }
  if (directoryOffset + directorySize > buffer.length) {
    throw new ExtractionError("zip archive's central directory runs past the end of the file");
  }

  const records = [];
  let offset = directoryOffset;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
      throw new ExtractionError("zip archive's central directory is truncated or malformed");
    }
    const method = buffer.readUInt16LE(offset + 10);
    let compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (compressedSize === ZIP64_SENTINEL) {
      throw new ExtractionError("zip64 archives are not supported; use the .tar.gz release asset");
    }
    records.push({ name, method, compressedSize, offset: localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return records;
}

/** The entry's bytes, read through its local header. */
function readEntry(buffer, record) {
  const header = record.offset;
  if (header + 30 > buffer.length || buffer.readUInt32LE(header) !== LOCAL_FILE_HEADER) {
    throw new ExtractionError(`zip entry '${record.name}' has a malformed local header`);
  }
  const nameLength = buffer.readUInt16LE(header + 26);
  const extraLength = buffer.readUInt16LE(header + 28);
  const start = header + 30 + nameLength + extraLength;
  if (start + record.compressedSize > buffer.length) {
    throw new ExtractionError(`zip entry '${record.name}' runs past the end of the archive`);
  }
  const payload = buffer.subarray(start, start + record.compressedSize);
  if (record.method === 0) return payload;
  if (record.method === 8) {
    try {
      return inflateRawSync(payload);
    } catch (error) {
      throw new ExtractionError(
        `zip entry '${record.name}' could not be decompressed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  throw new ExtractionError(`zip entry '${record.name}' uses unsupported compression method ${record.method}`);
}

/** Resolve an entry name inside `destination`, refusing anything that escapes it. */
export function safeJoin(destination, name) {
  const normalised = name.replace(/\\/g, "/");
  if (normalised.startsWith("/") || /^[A-Za-z]:/.test(normalised)) {
    throw new ExtractionError(`zip entry '${name}' is an absolute path`);
  }
  const segments = normalised.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) throw new ExtractionError(`zip entry '${name}' names no file`);
  if (segments.includes("..")) {
    throw new ExtractionError(`zip entry '${name}' leaves the extraction directory`);
  }
  const resolved = path.join(destination, ...segments);
  const relative = path.relative(destination, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ExtractionError(`zip entry '${name}' leaves the extraction directory`);
  }
  return resolved;
}

/** Extract every file in `buffer` into `destination`. */
export async function extractZip(buffer, destination, options = {}) {
  const onFile = options.onFile ?? (() => {});
  const records = readZipDirectory(buffer);
  for (const record of records) {
    if (record.name.endsWith("/")) continue;
    const target = safeJoin(destination, record.name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, readEntry(buffer, record));
    onFile(record.name);
  }
}
