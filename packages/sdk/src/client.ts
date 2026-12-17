import type { Document } from "bson";

import { Admin } from "./admin.js";
import { Collection } from "./collection.js";
import { Connection, type RequestOptions } from "./connection.js";
import { replyOrThrow } from "./errors.js";
import { parseUri, validateDatabaseName, type ParsedUri } from "./uri.js";

/** Options that override what the connection string says. */
export interface KryptonClientOptions {
  /** Milliseconds allowed to open a socket and complete the handshake. */
  connectTimeoutMS?: number;
  /** Milliseconds a command may wait for its reply; `0` disables the limit. */
  socketTimeoutMS?: number;
  /** A name for this client, reported in the handshake. */
  appName?: string;
}

const DEFAULT_DATABASE = "test";

/**
 * A connection to one KryptonDB server.
 *
 * ```ts
 * const client = await KryptonClient.connect("mongodb://127.0.0.1:27017/app");
 * const users = client.db("app").collection("users");
 * await users.insertOne({ name: "Ada" });
 * await client.close();
 * ```
 */
export class KryptonClient {
  private readonly connection: Connection;
  private readonly parsed: ParsedUri;

  private constructor(parsed: ParsedUri, connection: Connection) {
    this.parsed = parsed;
    this.connection = connection;
  }

  /** Open a connection and complete the `hello` handshake. */
  static async connect(uri: string, options: KryptonClientOptions = {}): Promise<KryptonClient> {
    const parsed = parseUri(uri);
    const merged: ParsedUri = {
      ...parsed,
      connectTimeoutMS: options.connectTimeoutMS ?? parsed.connectTimeoutMS,
      socketTimeoutMS: options.socketTimeoutMS ?? parsed.socketTimeoutMS,
      appName: options.appName ?? parsed.appName ?? "@nhrbuilds/kryptondb",
    };
    const connection = new Connection(merged, { appName: merged.appName });
    await connection.open();
    return new KryptonClient(merged, connection);
  }

  /** The connection string this client is using, in canonical form. */
  get uri(): string {
    const endpoint = this.parsed.endpoints[0];
    if (endpoint === undefined) return "mongodb://";
    const host =
      endpoint.kind === "tcp"
        ? `${endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`
        : encodeURIComponent(endpoint.path);
    const database = this.parsed.database ?? this.defaultDatabase;
    return `mongodb://${host}/${database}`;
  }

  /** The database the URI named, or `test`. */
  get defaultDatabase(): string {
    return this.parsed.database ?? DEFAULT_DATABASE;
  }

  /** The server's `hello` reply. */
  get serverInfo(): Document | undefined {
    return this.connection.serverInfo;
  }

  /** A database handle; the URI's database when no name is given. */
  db(name?: string): Db {
    return new Db(this, validateDatabaseName(name ?? this.defaultDatabase));
  }

  /** The server-level admin surface. */
  get admin(): Admin {
    return new Admin({ command: (command) => this.command("admin", command) });
  }

  /**
   * Run one command against `db`. `$db` is added when the command lacks it,
   * and an `ok: 0` reply is raised as a `KryptonError`.
   */
  async command(db: string, command: Document, options: RequestOptions = {}): Promise<Document> {
    return replyOrThrow(await this.connection.command(validateDatabaseName(db), command, options));
  }

  /** Every database on the server. */
  async listDatabases(): Promise<Document[]> {
    const reply = await this.command("admin", { listDatabases: 1 });
    return Array.isArray(reply.databases) ? (reply.databases as Document[]) : [];
  }

  /** Close the connection. Safe to call more than once. */
  async close(): Promise<void> {
    await this.connection.close();
  }

  /** `await using` support for TypeScript and Node 24+. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** One database on the server. */
export class Db {
  private readonly client: KryptonClient;
  readonly name: string;

  constructor(client: KryptonClient, name: string) {
    this.client = client;
    this.name = validateDatabaseName(name);
  }

  /** A typed collection handle. */
  collection<TSchema extends Document = Document>(name: string): Collection<TSchema> {
    return new Collection<TSchema>({
      database: this.name,
      name,
      command: (command, options) => this.command(command, options),
    });
  }

  /** Run one command against this database. */
  async command(command: Document, options: RequestOptions = {}): Promise<Document> {
    return this.client.command(this.name, command, options);
  }

  /** Drop this database and everything in it. */
  async dropDatabase(): Promise<void> {
    await this.client.admin.dropDatabase(this.name);
  }

  /** List this database's collections. */
  async listCollections(): Promise<Document[]> {
    const reply = await this.command({ listCollections: 1 });
    const cursor = reply.cursor as Document | undefined;
    return Array.isArray(cursor?.firstBatch) ? (cursor.firstBatch as Document[]) : [];
  }
}
