import type { Document } from "bson";

import type { RequestOptions } from "./connection.js";
import { asNumber } from "./errors.js";

/** Where a cursor sends `getMore` and `killCursors`. */
export interface CursorContext {
  /** The database the cursor's collection lives in. */
  readonly database: string;
  /** `db.collection`, as the server names the cursor's namespace. */
  readonly namespace: string;
  /** Run a command, adding `$db` for the cursor's database. */
  command(command: Document, options?: RequestOptions): Promise<Document>;
}

export interface CursorOptions {
  /** Documents the server sends per `getMore`. */
  batchSize?: number;
}

interface CursorState {
  id: number;
  namespace: string;
}

/**
 * A server cursor. `find` and `aggregate` return one; it answers `next`,
 * `toArray`, `for await`, and `close`, and `close` sends `killCursors` when
 * the server still holds a cursor. `next`, `toArray` and `close` accept the
 * same `signal`/`timeoutMS` options as a command.
 */
export class Cursor<TSchema extends Document = Document> implements AsyncIterable<TSchema> {
  private readonly context: CursorContext;
  private readonly batchSize: number | undefined;
  private state: CursorState;
  private closed = false;
  private buffered: Document[] = [];
  private remaining: number;

  constructor(
    context: CursorContext,
    reply: Document,
    options: CursorOptions = {},
    limit = 0,
  ) {
    this.context = context;
    this.batchSize = options.batchSize;
    this.remaining = limit > 0 ? limit : Number.POSITIVE_INFINITY;
    const cursor = reply.cursor as Document | undefined;
    if (cursor === undefined || cursor.id === undefined) {
      throw new TypeError("reply does not carry a cursor");
    }
    this.state = {
      id: asNumber(cursor.id),
      namespace: typeof cursor.ns === "string" ? cursor.ns : context.namespace,
    };
    this.buffered = documentsOf(cursor.firstBatch);
  }

  /** The server-side cursor id; `0` means the server holds none. */
  get id(): number {
    return this.state.id;
  }

  /** The number of documents already received and not yet returned. */
  get bufferedCount(): number {
    return this.buffered.length;
  }

  /** The next document, or `null` once the cursor is exhausted. */
  async next(options: RequestOptions = {}): Promise<TSchema | null> {
    if (this.closed) return null;
    while (this.buffered.length === 0) {
      if (this.remaining <= 0) {
        // A caller-set limit stopped the drain while the server may still
        // hold a cursor: release it rather than leak it.
        await this.close(options);
        return null;
      }
      if (this.state.id === 0) {
        this.closed = true;
        return null;
      }
      await this.fetchMore(options);
    }
    const document = this.buffered.shift() as Document;
    this.remaining -= 1;
    return document as TSchema;
  }

  /** Every remaining document, drained into one array. */
  async toArray(options: RequestOptions = {}): Promise<TSchema[]> {
    const out: TSchema[] = [];
    for (;;) {
      const document = await this.next(options);
      if (document === null) return out;
      out.push(document);
    }
  }

  /**
   * Release the server-side cursor. Safe to call more than once, and safe on
   * an exhausted cursor (the server then has nothing to kill).
   */
  async close(options: RequestOptions = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.buffered = [];
    const id = this.state.id;
    this.state.id = 0;
    if (id === 0) return;
    try {
      await this.context.command({ killCursors: this.collectionName(), cursors: [id] }, options);
    } catch {
      // A cursor on a dropped collection cannot be killed; there is nothing
      // left for the caller to do about it.
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<TSchema> {
    try {
      for (;;) {
        const document = await this.next();
        if (document === null) return;
        yield document;
      }
    } finally {
      await this.close();
    }
  }

  private async fetchMore(options: RequestOptions): Promise<void> {
    const command: Document = { getMore: this.state.id, collection: this.collectionName() };
    if (this.batchSize !== undefined) command.batchSize = this.batchSize;
    const reply = await this.context.command(command, options);
    const cursor = reply.cursor as Document | undefined;
    if (cursor === undefined) throw new TypeError("getMore reply does not carry a cursor");
    this.state.id = asNumber(cursor.id);
    if (typeof cursor.ns === "string") this.state.namespace = cursor.ns;
    this.buffered = documentsOf(cursor.nextBatch);
  }

  private collectionName(): string {
    const prefix = `${this.context.database}.`;
    return this.state.namespace.startsWith(prefix)
      ? this.state.namespace.slice(prefix.length)
      : this.context.namespace.slice(this.context.database.length + 1);
  }
}

function documentsOf(value: unknown): Document[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Document => entry !== null && typeof entry === "object");
}
