import { ObjectId, type Document } from "bson";

import type { RequestOptions } from "./connection.js";
import { Cursor, type CursorContext } from "./cursor.js";
import { KryptonError, asNumber, replyOrThrow, throwWriteErrors, writeErrorFrom } from "./errors.js";
import { validateCollectionName } from "./uri.js";
import { MAX_DOCUMENT_LENGTH, MAX_WRITE_BATCH_DOCUMENTS, documentLength } from "./wire.js";

/** A little headroom for the command's own fields and the array indexes. */
const DEFAULT_INSERT_BATCH_BYTES = 16_000_000;

/** What a collection needs from its client: a way to run one command. */
export interface CollectionContext {
  readonly database: string;
  readonly name: string;
  command(command: Document, options?: RequestOptions): Promise<Document>;
}

export interface FindOptions extends RequestOptions {
  projection?: Document;
  sort?: Document;
  limit?: number;
  skip?: number;
  /** Documents the server sends per batch (`find`) and per `getMore`. */
  batchSize?: number;
  hint?: Document | string;
}

export interface InsertOneOptions extends RequestOptions {
  bypassDocumentValidation?: boolean;
}

export interface InsertManyOptions extends RequestOptions {
  ordered?: boolean;
  bypassDocumentValidation?: boolean;
  /**
   * The most bytes of documents one `insert` command may carry. Defaults to
   * the server's 16 MiB document limit; lower it only for a server with a
   * smaller limit.
   */
  maxBatchBytes?: number;
}

export interface UpdateOptions extends RequestOptions {
  upsert?: boolean;
  hint?: Document | string;
}

export interface DeleteOptions extends RequestOptions {
  hint?: Document | string;
}

export interface CountOptions extends RequestOptions {
  skip?: number;
  limit?: number;
  hint?: Document | string;
}

export interface AggregateOptions extends RequestOptions {
  batchSize?: number;
}

export interface InsertOneResult {
  acknowledged: boolean;
  insertedId: unknown;
}

export interface InsertManyResult {
  acknowledged: boolean;
  insertedCount: number;
  insertedIds: Record<number, unknown>;
}

export interface UpdateResult {
  acknowledged: boolean;
  matchedCount: number;
  modifiedCount: number;
  upsertedId: unknown | null;
}

export interface DeleteResult {
  acknowledged: boolean;
  deletedCount: number;
}

export interface CreateIndexOptions extends RequestOptions {
  name?: string;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  [option: string]: unknown;
}

type UpdateSpec = Document | Document[];

/**
 * One collection. Every method sends commands and maps replies to the shape
 * the driver ecosystem expects, raising `KryptonError` for a server error
 * (including per-document `writeErrors`).
 */
export class Collection<TSchema extends Document = Document> {
  private readonly context: CollectionContext;

  constructor(context: CollectionContext) {
    validateCollectionName(context.name);
    this.context = context;
  }

  /** The collection's name. */
  get collectionName(): string {
    return this.context.name;
  }

  /** `database.collection`, the name the server uses in cursor replies. */
  get namespace(): string {
    return `${this.context.database}.${this.context.name}`;
  }

  /** The database this collection belongs to. */
  get databaseName(): string {
    return this.context.database;
  }

  async insertOne(document: TSchema, options: InsertOneOptions = {}): Promise<InsertOneResult> {
    const doc: Document = { ...document };
    if (doc._id === undefined) doc._id = new ObjectId();
    const command: Document = {
      insert: this.context.name,
      documents: [doc],
      ordered: true,
    };
    if (options.bypassDocumentValidation === true) command.bypassDocumentValidation = true;
    const reply = await this.command(command, options);
    const inserted = asNumber(reply.n);
    if (inserted !== 1) {
      throw new KryptonError(
        `the server reported ${inserted} inserted documents for insertOne`,
        { reply },
      );
    }
    return { acknowledged: true, insertedId: doc._id };
  }

  /**
   * Insert documents, splitting them across as many `insert` commands as the
   * server's document and batch limits require. With `ordered: true` (the
   * default) the first failing command stops the insert; with `ordered: false`
   * every command is attempted. Either way a `writeErrors[].index` is the
   * document's position in the array the caller passed.
   */
  async insertMany(
    documents: readonly TSchema[],
    options: InsertManyOptions = {},
  ): Promise<InsertManyResult> {
    if (documents.length === 0) {
      throw new TypeError("insertMany requires at least one document");
    }
    const ids: Record<number, unknown> = {};
    const docs: Document[] = [];
    const sizes: number[] = [];
    documents.forEach((document, index) => {
      const doc: Document = { ...document };
      if (doc._id === undefined) doc._id = new ObjectId();
      ids[index] = doc._id;
      let length: number;
      try {
        length = documentLength(doc);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new KryptonError(`document ${index} cannot be encoded: ${detail}`, {
          code: 10334,
          codeName: "BSONObjectTooLarge",
        });
      }
      if (length > MAX_DOCUMENT_LENGTH) {
        throw new KryptonError(
          `document ${index} encodes to ${length} bytes, past the server's ${MAX_DOCUMENT_LENGTH}-byte per-document limit`,
          { code: 10334, codeName: "BSONObjectTooLarge" },
        );
      }
      docs.push(doc);
      sizes.push(length);
    });

    const batches = planInsertBatches(sizes, options.maxBatchBytes ?? DEFAULT_INSERT_BATCH_BYTES);
    const ordered = options.ordered !== false;
    let insertedCount = 0;
    const writeErrors: Document[] = [];

    for (const batch of batches) {
      const inserted = docs.slice(batch.start, batch.start + batch.count);
      const command: Document = { insert: this.context.name, documents: inserted, ordered };
      if (options.bypassDocumentValidation === true) command.bypassDocumentValidation = true;
      const reply = await this.send(command, options);
      insertedCount += asNumber(reply.n);
      const errors = Array.isArray(reply.writeErrors) ? (reply.writeErrors as Document[]) : [];
      for (const error of errors) {
        writeErrors.push({ ...error, index: asNumber(error.index) + batch.start });
      }
      if (ordered && writeErrors.length > 0) break;
    }

    if (writeErrors.length > 0) {
      throw writeErrorFrom(writeErrors[0] as Document, { writeErrors, n: insertedCount });
    }
    return { acknowledged: true, insertedCount, insertedIds: ids };
  }

  /** The first document matching `filter`, or `null`. */
  async findOne(filter: Document = {}, options: FindOptions = {}): Promise<TSchema | null> {
    const command = this.findCommand(filter, { ...options, limit: 1 });
    command.singleBatch = true;
    const reply = await this.command(command, options);
    const cursor = reply.cursor as Document | undefined;
    const batch = cursor?.firstBatch;
    const id = asNumber(cursor?.id);
    if (id !== 0) {
      // `singleBatch` leaves no cursor on this server; if one is ever handed
      // back anyway, it must not be leaked.
      await this.killCursor(id, options);
    }
    if (!Array.isArray(batch) || batch.length === 0) return null;
    return batch[0] as TSchema;
  }

  /** A cursor over the documents matching `filter`. */
  async find(filter: Document = {}, options: FindOptions = {}): Promise<Cursor<TSchema>> {
    const reply = await this.command(this.findCommand(filter, options), options);
    return new Cursor<TSchema>(this.cursorContext(), reply, { batchSize: options.batchSize }, options.limit ?? 0);
  }

  async updateOne(
    filter: Document,
    update: UpdateSpec,
    options: UpdateOptions = {},
  ): Promise<UpdateResult> {
    return this.update(filter, update, { ...options, multi: false });
  }

  async updateMany(
    filter: Document,
    update: UpdateSpec,
    options: UpdateOptions = {},
  ): Promise<UpdateResult> {
    return this.update(filter, update, { ...options, multi: true });
  }

  async deleteOne(filter: Document = {}, options: DeleteOptions = {}): Promise<DeleteResult> {
    return this.remove(filter, 1, options);
  }

  async deleteMany(filter: Document = {}, options: DeleteOptions = {}): Promise<DeleteResult> {
    return this.remove(filter, 0, options);
  }

  /** The number of documents matching `filter`, honouring `skip` and `limit`. */
  async countDocuments(filter: Document = {}, options: CountOptions = {}): Promise<number> {
    const command: Document = { count: this.context.name, query: filter };
    if (options.skip !== undefined) command.skip = options.skip;
    if (options.limit !== undefined) command.limit = options.limit;
    if (options.hint !== undefined) command.hint = options.hint;
    const reply = await this.command(command, options);
    return asNumber(reply.n);
  }

  /** Run an aggregation pipeline and return a cursor over its documents. */
  async aggregate(pipeline: Document[], options: AggregateOptions = {}): Promise<Cursor<Document>> {
    const command: Document = {
      aggregate: this.context.name,
      pipeline,
      cursor: options.batchSize === undefined ? {} : { batchSize: options.batchSize },
    };
    const reply = await this.command(command, options);
    return new Cursor<Document>(this.cursorContext(), reply, { batchSize: options.batchSize });
  }

  /**
   * Create one index and return its name. `spec` is a key pattern such as
   * `{ email: 1 }`.
   */
  async createIndex(spec: Document, options: CreateIndexOptions = {}): Promise<string> {
    const { name, signal, timeoutMS, ...rest } = options;
    const indexName = name ?? indexNameFor(spec);
    const command: Document = {
      createIndexes: this.context.name,
      indexes: [{ key: spec, name: indexName, ...rest }],
    };
    await this.command(command, { signal, timeoutMS });
    return indexName;
  }

  /** List this collection's indexes. */
  async listIndexes(options: RequestOptions = {}): Promise<Document[]> {
    const reply = await this.context.command({ listIndexes: this.context.name }, options);
    const cursor = reply.cursor as Document | undefined;
    const batch = cursor?.firstBatch;
    const out: Document[] = Array.isArray(batch) ? (batch as Document[]) : [];
    let next = asNumber(cursor?.id);
    while (next !== 0) {
      const more = replyOrThrow(
        await this.context.command({ getMore: next, collection: this.context.name }, options),
      );
      const cursorDoc = more.cursor as Document | undefined;
      const documents = cursorDoc?.nextBatch;
      if (Array.isArray(documents)) out.push(...(documents as Document[]));
      next = asNumber(cursorDoc?.id);
    }
    return out;
  }

  /**
   * Drop the collection. A missing collection is not an error: the server
   * answers `{ok: 1, dropped: false}`, and the code-26 catch below is only a
   * defence in case a server ever reports `NamespaceNotFound` instead.
   */
  async drop(options: RequestOptions = {}): Promise<void> {
    try {
      await this.context.command({ drop: this.context.name }, options);
    } catch (error) {
      if (error instanceof KryptonError && error.code === 26) return;
      throw error;
    }
  }

  private findCommand(filter: Document, options: FindOptions): Document {
    const command: Document = { find: this.context.name, filter };
    if (options.projection !== undefined) command.projection = options.projection;
    if (options.sort !== undefined) command.sort = options.sort;
    if (options.limit !== undefined) command.limit = options.limit;
    if (options.skip !== undefined) command.skip = options.skip;
    if (options.batchSize !== undefined) command.batchSize = options.batchSize;
    if (options.hint !== undefined) command.hint = options.hint;
    return command;
  }

  private async update(
    filter: Document,
    update: UpdateSpec,
    options: UpdateOptions & { multi: boolean },
  ): Promise<UpdateResult> {
    const statement: Document = { q: filter, u: update, multi: options.multi, upsert: options.upsert === true };
    if (options.hint !== undefined) statement.hint = options.hint;
    const reply = await this.command({ update: this.context.name, updates: [statement] }, options);
    const upserted = Array.isArray(reply.upserted) ? (reply.upserted[0] as Document | undefined) : undefined;
    return {
      acknowledged: true,
      matchedCount: asNumber(reply.n),
      modifiedCount: asNumber(reply.nModified),
      upsertedId: upserted?._id ?? null,
    };
  }

  private async remove(
    filter: Document,
    limit: number,
    options: DeleteOptions,
  ): Promise<DeleteResult> {
    const statement: Document = { q: filter, limit };
    if (options.hint !== undefined) statement.hint = options.hint;
    const reply = await this.command({ delete: this.context.name, deletes: [statement] }, options);
    return { acknowledged: true, deletedCount: asNumber(reply.n) };
  }

  private async killCursor(id: number, options: RequestOptions): Promise<void> {
    try {
      await this.context.command({ killCursors: this.context.name, cursors: [id] }, options);
    } catch {
      // The collection may be gone; there is nothing left to kill.
    }
  }

  /** Run a command and raise a command-level failure, but not write errors. */
  private async send(command: Document, options?: RequestOptions): Promise<Document> {
    return replyOrThrow(await this.context.command(command, options));
  }

  /** Run a command, raising command-level failures and write errors. */
  private async command(command: Document, options?: RequestOptions): Promise<Document> {
    const reply = await this.send(command, options);
    throwWriteErrors(reply);
    return reply;
  }

  private cursorContext(): CursorContext {
    return {
      database: this.context.database,
      namespace: this.namespace,
      command: (command, options) => this.command(command, options),
    };
  }
}

/**
 * The name a key pattern gets when the caller does not choose one:
 * `{ a: 1, "b.c": -1 }` is `a_1_b.c_-1`.
 */
export function indexNameFor(spec: Document): string {
  return Object.entries(spec)
    .map(([field, direction]) => `${field}_${direction === undefined ? "" : String(direction)}`)
    .join("_");
}

/**
 * Group documents into insert commands: each batch stays under `maxBytes` and
 * under the server's batch-document cap. A batch always holds at least one
 * document, since a single document past `maxBytes` is a caller error the
 * server will report.
 */
export function planInsertBatches(
  sizes: readonly number[],
  maxBytes: number,
): Array<{ start: number; count: number }> {
  const budget = Math.max(1, maxBytes);
  const batches: Array<{ start: number; count: number }> = [];
  let start = 0;
  let bytes = 0;
  let count = 0;
  sizes.forEach((size, index) => {
    const wouldOverflow = count > 0 && (bytes + size > budget || count >= MAX_WRITE_BATCH_DOCUMENTS);
    if (wouldOverflow) {
      batches.push({ start, count });
      start = index;
      bytes = 0;
      count = 0;
    }
    bytes += size;
    count += 1;
  });
  if (count > 0) batches.push({ start, count });
  return batches;
}
