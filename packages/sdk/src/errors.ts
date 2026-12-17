import type { Document } from "bson";

/**
 * An error reported by the KryptonDB server: either a command-level failure
 * (`ok: 0`) or one entry of a write batch's `writeErrors` array.
 */
export class KryptonError extends Error {
  /** The server's numeric error code, when it reported one. */
  readonly code: number | undefined;
  /** The server's symbolic name for the code, when it reported one. */
  readonly codeName: string | undefined;
  /** The full reply the server sent, unmodified. */
  readonly reply: Document;
  /** For a write error, the index of the failing statement in the batch. */
  readonly index: number | undefined;

  constructor(
    message: string,
    options: {
      code?: number | undefined;
      codeName?: string | undefined;
      reply?: Document;
      index?: number | undefined;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "KryptonError";
    this.code = options.code;
    this.codeName = options.codeName;
    this.reply = options.reply ?? {};
    this.index = options.index;
  }
}

/**
 * The transport failed: the socket could not be opened, was closed while a
 * request was in flight, or the reply did not arrive within the timeout.
 * The connection is unusable afterwards; the client opens a new one on the
 * next command.
 */
export class KryptonConnectionError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "KryptonConnectionError";
  }
}

/** The server replied with a frame the client cannot parse. */
export class KryptonProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KryptonProtocolError";
  }
}

/**
 * The symbolic names KryptonDB clients rely on for the codes a write batch can
 * carry. A `writeErrors` entry is `{index, code, errmsg}`, with no name, so the
 * client resolves the few names callers branch on.
 */
const CODE_NAMES: Record<number, string> = {
  2: "BadValue",
  9: "FailedToParse",
  43: "CursorNotFound",
  11000: "DuplicateKey",
  11001: "DuplicateKey",
  121: "DocumentValidationFailure",
};

export function codeNameFor(code: number | undefined): string | undefined {
  return code === undefined ? undefined : CODE_NAMES[code];
}

/** True when the server rejected the write because a unique key exists. */
export function isDuplicateKeyError(error: unknown): boolean {
  return error instanceof KryptonError && (error.code === 11000 || error.code === 11001);
}

function numeric(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  // bson decodes Int64 as a Long-like object with a `toNumber` method.
  if (value && typeof value === "object" && "toNumber" in value) {
    const fn = (value as { toNumber?: unknown }).toNumber;
    if (typeof fn === "function") return fn.call(value) as number;
  }
  return undefined;
}

/** Throw for an `ok: 0` reply; return the reply otherwise. */
export function replyOrThrow(reply: Document): Document {
  const ok = reply.ok;
  if (ok === true || ok === 1 || (typeof ok === "number" && ok !== 0)) return reply;
  const code = numeric(reply.code);
  const errmsg = typeof reply.errmsg === "string" ? reply.errmsg : "command failed";
  const codeName =
    typeof reply.codeName === "string" ? reply.codeName : codeNameFor(code);
  throw new KryptonError(
    code === undefined ? errmsg : `${errmsg} (code ${code}${codeName ? `, ${codeName}` : ""})`,
    { code, codeName, reply },
  );
}

/**
 * The error one `writeErrors` entry describes. The entry is `{index, code,
 * errmsg}` with no name, so the name comes from the client's code table.
 */
export function writeErrorFrom(entry: Document, reply: Document = {}): KryptonError {
  const index = numeric(entry.index);
  const code = numeric(entry.code);
  const codeName = typeof entry.codeName === "string" ? entry.codeName : codeNameFor(code);
  const errmsg = typeof entry.errmsg === "string" ? entry.errmsg : "write failed";
  return new KryptonError(`${errmsg} (code ${code ?? "unknown"}${codeName ? `, ${codeName}` : ""})`, {
    code,
    codeName,
    reply,
    index,
  });
}

/** Throw the first entry of a write batch's `writeErrors`, if there is one. */
export function throwWriteErrors(reply: Document): void {
  const errors = reply.writeErrors;
  if (!Array.isArray(errors) || errors.length === 0) return;
  throw writeErrorFrom(errors[0] as Document, reply);
}

/** The numeric `ok`-style value of a reply field, tolerating Int32/Int64. */
export function asNumber(value: unknown, fallback = 0): number {
  return numeric(value) ?? fallback;
}
