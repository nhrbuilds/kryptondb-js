import { isIPv6 } from "node:net";

/** Where a KryptonDB server listens. */
export type Endpoint =
  | { readonly kind: "tcp"; readonly host: string; readonly port: number }
  | { readonly kind: "unix"; readonly path: string }
  | { readonly kind: "pipe"; readonly path: string };

/** A parsed connection string plus the options the client honours. */
export interface ParsedUri {
  readonly endpoints: readonly Endpoint[];
  /** The database named in the URI path, if any. */
  readonly database?: string;
  readonly connectTimeoutMS: number;
  readonly socketTimeoutMS: number;
  readonly appName?: string;
  /** Every query option, decoded, whether or not the client uses it. */
  readonly options: Readonly<Record<string, string>>;
}

export const DEFAULT_PORT = 27017;
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;

/** The options this client reads. Everything else is ignored. */
export const ACCEPTED_OPTIONS = ["connectTimeoutMS", "socketTimeoutMS", "appName"] as const;

const SUPPORTED_SCHEMES = new Set(["mongodb", "kryptondb"]);

/** Options that would promise something the server cannot do. */
const REFUSED_OPTIONS: ReadonlyMap<string, string> = new Map([
  ["tls", "KryptonDB has no TLS listener, so the connection would be plaintext"],
  ["ssl", "KryptonDB has no TLS listener, so the connection would be plaintext"],
  ["tlscafile", "KryptonDB has no TLS listener, so the connection would be plaintext"],
  ["tlscertificatekeyfile", "KryptonDB has no TLS listener, so the connection would be plaintext"],
  ["tlsallowinvalidcertificates", "KryptonDB has no TLS listener, so the connection would be plaintext"],
  ["tlsinsecure", "KryptonDB has no TLS listener, so the connection would be plaintext"],
  ["authmechanism", "KryptonDB has no authentication"],
  ["authsource", "KryptonDB has no authentication"],
  ["replicaset", "KryptonDB is a single server, not a replica set"],
  ["directconnection", "KryptonDB is a single server; connect to one host and port"],
  ["loadbalanced", "KryptonDB is a single server, not a load-balanced cluster"],
]);

/**
 * Thrown when a connection string cannot be parsed. It is a `TypeError`
 * because a malformed URI is a programming error, not a server condition.
 */
export class InvalidUriError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUriError";
  }
}

function percentDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    throw new InvalidUriError(`malformed percent-encoding in '${value}'`);
  }
}

function parsePort(value: string, original: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidUriError(`invalid port '${value}' in host '${original}'`);
  }
  const port = Number(value);
  if (port < 1 || port > 65_535) {
    throw new InvalidUriError(`port ${port} is out of range in host '${original}'`);
  }
  return port;
}

/** `\\.\pipe\name`, `//./pipe/name`, and the percent-encoded forms of both. */
function namedPipePath(decoded: string): string | undefined {
  const normalised = decoded.replace(/\//g, "\\");
  if (normalised.startsWith("\\\\.\\pipe\\")) return normalised;
  return undefined;
}

/**
 * A bracketed IPv6 literal, including a link-local zone index
 * (`fe80::1%eth0`, which a URI spells `fe80::1%25eth0`).
 */
function isIpv6Literal(literal: string): boolean {
  if (literal.length === 0) return false;
  const zoneStart = literal.indexOf("%");
  const address = zoneStart < 0 ? literal : literal.slice(0, zoneStart);
  if (zoneStart >= 0) {
    const zone = literal.slice(zoneStart + 1);
    if (zone.length === 0) return false;
    if (/[\s/\\]/.test(zone)) return false;
  }
  return address.length > 0 && isIPv6(address);
}

function parseHostEntry(raw: string): Endpoint {
  if (raw.length === 0) throw new InvalidUriError("empty host entry in URI");

  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    if (close < 0) throw new InvalidUriError(`unterminated IPv6 literal '${raw}'`);
    // A URI spells the zone separator as `%25`; accept the bare `%` too.
    const literal = raw.slice(1, close).replace(/%25/gi, "%");
    if (!isIpv6Literal(literal)) {
      throw new InvalidUriError(`invalid IPv6 address '[${literal}]'`);
    }
    const rest = raw.slice(close + 1);
    if (rest.length === 0) return { kind: "tcp", host: literal, port: DEFAULT_PORT };
    if (!rest.startsWith(":")) {
      throw new InvalidUriError(`unexpected characters after IPv6 literal in '${raw}'`);
    }
    return { kind: "tcp", host: literal, port: parsePort(rest.slice(1), raw) };
  }
  if (raw.includes("[") || raw.includes("]")) {
    throw new InvalidUriError(`misplaced bracket in host '${raw}'`);
  }

  const decoded = percentDecode(raw);
  const pipe = namedPipePath(decoded);
  if (pipe !== undefined) return { kind: "pipe", path: pipe };

  // A decoded host that contains a path separator is a Unix socket path
  // (`%2Ftmp%2Fkryptondb.sock`), never a host name.
  if (decoded.includes("/")) {
    const path = decoded.replace(/\/+$/, "");
    if (path.length === 0) throw new InvalidUriError(`empty Unix socket path in '${raw}'`);
    if (path.includes("\0")) {
      throw new InvalidUriError("Unix socket path must not contain NUL bytes");
    }
    return { kind: "unix", path };
  }

  const colon = decoded.lastIndexOf(":");
  if (colon === -1) {
    if (decoded.length === 0) throw new InvalidUriError(`empty host in '${raw}'`);
    return { kind: "tcp", host: decoded, port: DEFAULT_PORT };
  }
  const host = decoded.slice(0, colon);
  const portText = decoded.slice(colon + 1);
  if (host.includes(":")) {
    throw new InvalidUriError(`IPv6 address '${decoded}' must be enclosed in brackets`);
  }
  if (host.length === 0) throw new InvalidUriError(`empty host in '${raw}'`);
  return { kind: "tcp", host, port: parsePort(portText, raw) };
}

function parseTimeout(name: string, value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new InvalidUriError(`${name} must be a non-negative integer of milliseconds`);
  }
  const ms = Number(value.trim());
  if (!Number.isSafeInteger(ms)) {
    throw new InvalidUriError(`${name} is too large`);
  }
  return ms;
}

/**
 * Validate a database name the way the server does, so a typo fails here
 * rather than as a server error on the first command.
 */
export function validateDatabaseName(name: string): string {
  if (name.length === 0 || name.length > 64) {
    throw new InvalidUriError("database name must be 1 to 64 characters");
  }
  if (
    name.includes("$") ||
    name.includes(".") ||
    name.startsWith("-") ||
    !/^[A-Za-z0-9_-]+$/.test(name)
  ) {
    throw new InvalidUriError(
      `invalid database name '${name}': use letters, digits, '_' and '-'`,
    );
  }
  return name;
}

export function validateCollectionName(name: string): string {
  if (name.length === 0 || name.length > 120) {
    throw new InvalidUriError("collection name must be 1 to 120 characters");
  }
  if (name.startsWith("$") || name.includes("\0")) {
    throw new InvalidUriError(`invalid collection name '${name}'`);
  }
  return name;
}

/**
 * Parse a KryptonDB connection string.
 *
 * ```
 * mongodb://127.0.0.1:27017/app
 * mongodb://[::1]:27017/?connectTimeoutMS=1000
 * mongodb://%2Ftmp%2Fkryptondb.sock/app
 * mongodb://%5C%5C.%5Cpipe%5Ckryptondb
 * ```
 */
export function parseUri(uri: string): ParsedUri {
  if (typeof uri !== "string" || uri.length === 0) {
    throw new InvalidUriError("connection string cannot be empty");
  }
  if (/[\s\u0000-\u001f]/.test(uri)) {
    throw new InvalidUriError("connection string must not contain whitespace or control characters");
  }
  const schemeEnd = uri.indexOf("://");
  if (schemeEnd < 0) {
    throw new InvalidUriError("connection string must start with mongodb://");
  }
  const scheme = uri.slice(0, schemeEnd).toLowerCase();
  if (scheme === "mongodb+srv") {
    throw new InvalidUriError(
      "mongodb+srv:// URIs are not supported; pass a direct mongodb://host[:port] URI",
    );
  }
  if (!SUPPORTED_SCHEMES.has(scheme)) {
    throw new InvalidUriError(`unsupported URI scheme '${scheme}'; expected mongodb://`);
  }

  let rest = uri.slice(schemeEnd + 3);
  let query: string | undefined;
  const questionMark = rest.indexOf("?");
  if (questionMark >= 0) {
    query = rest.slice(questionMark + 1);
    rest = rest.slice(0, questionMark);
  }
  let dbPath: string | undefined;
  const slash = rest.indexOf("/");
  if (slash >= 0) {
    dbPath = rest.slice(slash + 1);
    rest = rest.slice(0, slash);
  }
  if (dbPath !== undefined && dbPath.includes("/")) {
    throw new InvalidUriError("connection string may name at most one database");
  }

  let hostsPart = rest;
  const at = rest.lastIndexOf("@");
  if (at >= 0) hostsPart = rest.slice(at + 1);
  if (hostsPart.length === 0) throw new InvalidUriError("connection string must include a host");

  const endpoints = hostsPart.split(",").map(parseHostEntry);

  let connectTimeoutMS = DEFAULT_CONNECT_TIMEOUT_MS;
  let socketTimeoutMS = DEFAULT_SOCKET_TIMEOUT_MS;
  let appName: string | undefined;
  const options: Record<string, string> = {};
  if (query) {
    for (const pair of query.split("&")) {
      if (pair.length === 0) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        throw new InvalidUriError(`malformed query option '${pair}'; expected key=value`);
      }
      const key = percentDecode(pair.slice(0, eq));
      const value = percentDecode(pair.slice(eq + 1));
      const lower = key.toLowerCase();
      const refused = REFUSED_OPTIONS.get(lower);
      if (refused !== undefined) {
        throw new InvalidUriError(`the URI option '${key}' is not supported: ${refused}`);
      }
      if (lower === "connecttimeoutms") connectTimeoutMS = parseTimeout(key, value);
      else if (lower === "sockettimeoutms") socketTimeoutMS = parseTimeout(key, value);
      else if (lower === "appname") appName = value;
      options[key] = value;
    }
  }

  if (at >= 0) {
    const userinfo = rest.slice(0, at);
    if (userinfo.length === 0) throw new InvalidUriError("empty userinfo before '@'");
    if (userinfo.includes("@")) throw new InvalidUriError("unescaped '@' in userinfo");
    throw new InvalidUriError(
      "credentials are not supported: KryptonDB has no authentication, so a URI must not carry a user or password",
    );
  }

  let database: string | undefined;
  if (dbPath !== undefined && dbPath.length > 0) {
    database = validateDatabaseName(percentDecode(dbPath));
  }

  const result: ParsedUri = {
    endpoints,
    connectTimeoutMS,
    socketTimeoutMS,
    options,
    ...(database === undefined ? {} : { database }),
    ...(appName === undefined ? {} : { appName }),
  };
  return result;
}

/** A short human-readable label for one endpoint, for error messages. */
export function describeEndpoint(endpoint: Endpoint): string {
  switch (endpoint.kind) {
    case "tcp":
      return endpoint.host.includes(":") ? `[${endpoint.host}]:${endpoint.port}` : `${endpoint.host}:${endpoint.port}`;
    case "unix":
      return endpoint.path;
    case "pipe":
      return endpoint.path;
  }
}
