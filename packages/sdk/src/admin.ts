import type { Document } from "bson";

import { asNumber, replyOrThrow } from "./errors.js";

/** One database as `listDatabases` reports it. */
export interface DatabaseInfo {
  name: string;
  sizeOnDisk: number;
  empty: boolean;
}

/** One branch as `listForks` and `runtimeStatus` report it. */
export interface ForkInfo {
  name: string;
  collections: number;
  documents: number;
  estimatedBytes: number;
  ownBytes: number;
  ttlSecsRemaining?: number;
}

export interface ForkOptions {
  /** The branch's lifetime, in milliseconds. */
  ttlMillis?: number;
  /** How long the branch survives after its last session ends, in milliseconds. */
  graceMillis?: number;
}

export interface ForkResult {
  forked: boolean;
  source: string;
  target: string;
  timeMicros: number;
}

/** The context an admin operation needs: run one command against `admin`. */
export interface AdminContext {
  command(command: Document): Promise<Document>;
}

/**
 * The server-level surface: databases and the branch (fork) commands that
 * KryptonDB adds to the wire. All of it runs against the `admin` database.
 */
export class Admin {
  private readonly context: AdminContext;

  constructor(context: AdminContext) {
    this.context = context;
  }

  /** Every database on the server. */
  async listDatabases(filter?: Document): Promise<DatabaseInfo[]> {
    const command: Document = { listDatabases: 1 };
    if (filter !== undefined) command.filter = filter;
    const reply = replyOrThrow(await this.context.command(command));
    const databases = Array.isArray(reply.databases) ? (reply.databases as Document[]) : [];
    return databases.map((entry) => ({
      name: String(entry.name ?? ""),
      sizeOnDisk: asNumber(entry.sizeOnDisk),
      empty: entry.empty === true,
    }));
  }

  /** Drop a database: every collection and index in it. */
  async dropDatabase(name: string): Promise<void> {
    replyOrThrow(await this.context.command({ dropDatabase: 1, $db: name }));
  }

  /**
   * Copy `template` into a new branch database `as`. The branch shares the
   * template's documents copy-on-write and carries its own writes, so a test
   * worker can run against a template nobody else changes.
   */
  async forkDatabase(template: string, as: string, options: ForkOptions = {}): Promise<ForkResult> {
    const command: Document = { forkDatabase: template, as };
    if (options.ttlMillis !== undefined) command.ttlMillis = options.ttlMillis;
    if (options.graceMillis !== undefined) command.graceMillis = options.graceMillis;
    const reply = replyOrThrow(await this.context.command(command));
    return {
      forked: reply.forked === true,
      source: typeof reply.source === "string" ? reply.source : template,
      target: typeof reply.target === "string" ? reply.target : as,
      timeMicros: asNumber(reply.time_micros),
    };
  }

  /** Every branch the server holds, with its size and remaining lifetime. */
  async listForks(): Promise<ForkInfo[]> {
    const reply = replyOrThrow(await this.context.command({ listForks: 1 }));
    const forks = Array.isArray(reply.forks) ? (reply.forks as Document[]) : [];
    return forks.map(toForkInfo);
  }

  /** Runtime counters: databases, memory, cursors, sessions. */
  async runtimeStatus(): Promise<Document> {
    return replyOrThrow(await this.context.command({ runtimeStatus: 1 }));
  }

  /**
   * Seal a database so it refuses writes, or unseal it. A sealed template is
   * what keeps a test or agent from changing the base every branch inherits.
   */
  async sealDatabase(name: string, seal = true): Promise<boolean> {
    const command: Document = seal ? { sealDatabase: name } : { unsealDatabase: name };
    const reply = replyOrThrow(await this.context.command(command));
    return seal ? reply.sealed === true : reply.unsealed === true;
  }

  /** Drop a branch database. */
  async dropFork(name: string): Promise<void> {
    await this.dropDatabase(name);
  }
}

function toForkInfo(entry: Document): ForkInfo {
  const info: ForkInfo = {
    name: String(entry.name ?? ""),
    collections: asNumber(entry.collections),
    documents: asNumber(entry.documents),
    estimatedBytes: asNumber(entry.estimatedBytes),
    ownBytes: asNumber(entry.ownBytes),
  };
  if (entry.ttlSecsRemaining !== undefined) {
    info.ttlSecsRemaining = asNumber(entry.ttlSecsRemaining);
  }
  return info;
}
