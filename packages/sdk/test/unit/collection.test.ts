import assert from "node:assert/strict";
import { test } from "node:test";

import type { Document } from "bson";

import { Collection, planInsertBatches, type CollectionContext } from "../../src/collection.js";
import type { RequestOptions } from "../../src/connection.js";
import { KryptonError, isDuplicateKeyError } from "../../src/errors.js";
import { MAX_DOCUMENT_LENGTH } from "../../src/wire.js";

interface SentCommand {
  command: Document;
  options: RequestOptions | undefined;
}

/** A collection context that answers from a script and records commands. */
class FakeContext implements CollectionContext {
  readonly database = "app";
  readonly name = "items";
  readonly sent: SentCommand[] = [];
  private readonly replies: Array<Document | Error | ((command: Document) => Document)>;

  constructor(replies: Array<Document | Error | ((command: Document) => Document)>) {
    this.replies = replies;
  }

  async command(command: Document, options?: RequestOptions): Promise<Document> {
    this.sent.push({ command, options });
    const reply = this.replies.shift();
    if (reply === undefined) throw new Error("unexpected command");
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply(command) : reply;
  }
}

/** A document whose encoded size is about `bytes`. */
function sizedDocument(index: number, bytes: number): Document {
  return { _id: index, payload: "x".repeat(Math.max(0, bytes - 40)) };
}

test("insertMany splits documents into commands under the byte budget", async () => {
  const context = new FakeContext([
    { ok: 1, n: 2 },
    { ok: 1, n: 2 },
    { ok: 1, n: 1 },
  ]);
  const items = new Collection(context);
  const result = await items.insertMany(
    [1, 2, 3, 4, 5].map((index) => sizedDocument(index, 100)),
    { maxBatchBytes: 250 },
  );
  assert.equal(result.insertedCount, 5);
  assert.deepEqual(Object.keys(result.insertedIds), ["0", "1", "2", "3", "4"]);
  assert.equal(context.sent.length, 3);
  assert.deepEqual(
    context.sent.map((entry) => (entry.command.documents as Document[]).length),
    [2, 2, 1],
  );
  assert.equal(context.sent.every((entry) => entry.command.insert === "items"), true);
});

test("insertMany re-indexes a duplicate found in a later chunk (ordered)", async () => {
  const context = new FakeContext([
    { ok: 1, n: 2 },
    { ok: 1, n: 1, writeErrors: [{ index: 0, code: 11000, errmsg: "E11000 duplicate key" }] },
  ]);
  const items = new Collection(context);
  await assert.rejects(
    items.insertMany(
      [1, 2, 3, 4].map((index) => sizedDocument(index, 100)),
      { maxBatchBytes: 250, ordered: true },
    ),
    (error: unknown) => {
      assert.ok(error instanceof KryptonError);
      assert.equal(error.code, 11000);
      assert.equal(error.codeName, "DuplicateKey");
      assert.equal(error.index, 2, "the index is the caller's, not the chunk's");
      assert.equal(isDuplicateKeyError(error), true);
      return true;
    },
  );
  assert.equal(context.sent.length, 2, "ordered insert stops at the failing chunk");
});

test("insertMany attempts every chunk when unordered, merging the failures", async () => {
  const context = new FakeContext([
    { ok: 1, n: 1, writeErrors: [{ index: 1, code: 11000, errmsg: "E11000 duplicate key" }] },
    { ok: 1, n: 2 },
    { ok: 1, n: 0, writeErrors: [{ index: 0, code: 11000, errmsg: "E11000 duplicate key" }] },
  ]);
  const items = new Collection(context);
  await assert.rejects(
    items.insertMany(
      [1, 2, 3, 4, 5].map((index) => sizedDocument(index, 100)),
      { maxBatchBytes: 250, ordered: false },
    ),
    (error: unknown) => {
      assert.ok(error instanceof KryptonError);
      assert.equal(error.index, 1);
      const replyErrors = error.reply.writeErrors as Document[];
      assert.deepEqual(
        replyErrors.map((entry) => entry.index),
        [1, 4],
      );
      assert.equal(error.reply.n, 3);
      return true;
    },
  );
  assert.equal(context.sent.length, 3, "unordered insert runs every chunk");
});

test("insertMany refuses one document past the server's limit, naming its index", async () => {
  const items = new Collection(new FakeContext([]));
  const tooBig = { _id: 1, payload: "x".repeat(MAX_DOCUMENT_LENGTH + 1024) };
  await assert.rejects(items.insertMany([sizedDocument(1, 100), tooBig]), (error: unknown) => {
    assert.ok(error instanceof KryptonError);
    assert.match(error.message, /document 1 encodes to \d+ bytes/);
    assert.match(error.message, /16777216/);
    return true;
  });
});

test("insertOne verifies that exactly one document was written", async () => {
  const items = new Collection(new FakeContext([{ ok: 1, n: 0 }]));
  await assert.rejects(items.insertOne({ _id: 1 }), (error: unknown) => {
    assert.ok(error instanceof KryptonError);
    assert.match(error.message, /0 inserted documents/);
    return true;
  });
});

test("findOne kills a cursor the server left open", async () => {
  const context = new FakeContext([
    { cursor: { id: 77, ns: "app.items", firstBatch: [{ _id: 1 }] }, ok: 1 },
    { ok: 1 },
  ]);
  const items = new Collection(context);
  assert.deepEqual(await items.findOne({ _id: 1 }), { _id: 1 });
  assert.deepEqual(context.sent[1]?.command, { killCursors: "items", cursors: [77] });
});

test("find commands carry the signal and timeout the caller passed", async () => {
  const context = new FakeContext([{ cursor: { id: 0, ns: "app.items", firstBatch: [] }, ok: 1 }]);
  const items = new Collection(context);
  const controller = new AbortController();
  await items.find({}, { signal: controller.signal, timeoutMS: 900 });
  assert.equal(context.sent[0]?.options?.timeoutMS, 900);
  assert.equal(context.sent[0]?.options?.signal, controller.signal);
});

test("createIndex does not leak request options into the index spec", async () => {
  const context = new FakeContext([{ ok: 1, numIndexesAfter: 2 }]);
  const items = new Collection(context);
  const controller = new AbortController();
  const name = await items.createIndex({ email: 1 }, { unique: true, signal: controller.signal, timeoutMS: 500 });
  assert.equal(name, "email_1");
  const index = (context.sent[0]?.command.indexes as Document[])[0] as Document;
  assert.deepEqual(index, { key: { email: 1 }, name: "email_1", unique: true });
  assert.equal(context.sent[0]?.options?.timeoutMS, 500);
});

test("drop tolerates a NamespaceNotFound reply", async () => {
  const items = new Collection(new FakeContext([
    new KryptonError("ns not found (code 26, NamespaceNotFound)", { code: 26 }),
  ]));
  await items.drop();
});

test("planInsertBatches keeps order, size and document caps", () => {
  assert.deepEqual(planInsertBatches([], 100), []);
  assert.deepEqual(planInsertBatches([10, 20, 30], 1_000), [{ start: 0, count: 3 }]);
  assert.deepEqual(planInsertBatches([60, 60, 60], 100), [
    { start: 0, count: 1 },
    { start: 1, count: 1 },
    { start: 2, count: 1 },
  ]);
  assert.deepEqual(planInsertBatches([10, 10, 10, 10], 25), [
    { start: 0, count: 2 },
    { start: 2, count: 2 },
  ]);
  const many = new Array(100_001).fill(1);
  const batches = planInsertBatches(many, 1_000_000);
  assert.equal(batches.length, 2);
  assert.equal(batches[0]?.count, 100_000);
  assert.equal(batches[1]?.count, 1);
});
