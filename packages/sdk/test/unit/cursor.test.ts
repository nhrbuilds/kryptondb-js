import assert from "node:assert/strict";
import { test } from "node:test";

import type { Document } from "bson";

import type { RequestOptions } from "../../src/connection.js";
import { Cursor, type CursorContext } from "../../src/cursor.js";
import { KryptonError } from "../../src/errors.js";

interface SentCommand {
  command: Document;
  options: RequestOptions | undefined;
}

/** A cursor context that answers from a script and records what it was sent. */
class FakeContext implements CursorContext {
  readonly database = "app";
  readonly namespace = "app.items";
  readonly sent: SentCommand[] = [];
  private readonly replies: Array<Document | Error>;

  constructor(replies: Array<Document | Error>) {
    this.replies = replies;
  }

  async command(command: Document, options?: RequestOptions): Promise<Document> {
    this.sent.push({ command, options });
    const reply = this.replies.shift();
    if (reply === undefined) throw new Error("unexpected command");
    if (reply instanceof Error) throw reply;
    return reply;
  }
}

function firstBatch(documents: Document[], id: number): Document {
  return { cursor: { id, ns: "app.items", firstBatch: documents }, ok: 1 };
}

function nextBatch(documents: Document[], id: number): Document {
  return { cursor: { id, ns: "app.items", nextBatch: documents }, ok: 1 };
}

test("drains a single batch and reports exhaustion", async () => {
  const context = new FakeContext([]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }, { _id: 2 }], 0));
  assert.equal(cursor.id, 0);
  assert.deepEqual(await cursor.next(), { _id: 1 });
  assert.deepEqual(await cursor.next(), { _id: 2 });
  assert.equal(await cursor.next(), null);
  assert.equal(await cursor.next(), null, "an exhausted cursor stays empty");
  assert.equal(context.sent.length, 0);
});

test("fetches the next batch with getMore and the collection name", async () => {
  const context = new FakeContext([nextBatch([{ _id: 3 }], 0)]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }, { _id: 2 }], 7), { batchSize: 2 });
  assert.deepEqual(await cursor.toArray(), [{ _id: 1 }, { _id: 2 }, { _id: 3 }]);
  assert.equal(context.sent.length, 1);
  assert.deepEqual(context.sent[0]?.command, { getMore: 7, collection: "items", batchSize: 2 });
  assert.equal(cursor.id, 0);
});

test("close() on a live cursor sends killCursors exactly once", async () => {
  const context = new FakeContext([{ ok: 1, cursorsKilled: [9] }]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }], 9));
  await cursor.close();
  await cursor.close();
  assert.deepEqual(context.sent.map((entry) => entry.command), [{ killCursors: "items", cursors: [9] }]);
  assert.equal(cursor.id, 0);
  assert.equal(await cursor.next(), null);
});

test("a getMore failure surfaces as the server's error and stops the cursor", async () => {
  const context = new FakeContext([
    new KryptonError("cursor not found (code 43, CursorNotFound)", { code: 43, codeName: "CursorNotFound" }),
  ]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }], 4));
  assert.deepEqual(await cursor.next(), { _id: 1 });
  await assert.rejects(cursor.next(), (error: unknown) => {
    assert.ok(error instanceof KryptonError);
    assert.equal(error.code, 43);
    return true;
  });
});

test("for await stops at exhaustion and closes the cursor", async () => {
  const context = new FakeContext([nextBatch([{ _id: 3 }, { _id: 4 }], 11), { ok: 1 }]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }, { _id: 2 }], 11));
  const seen: unknown[] = [];
  for await (const document of cursor) {
    seen.push(document._id);
    if (seen.length === 3) break;
  }
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(context.sent.map((entry) => Object.keys(entry.command)[0]), ["getMore", "killCursors"]);
});

test("a caller-set limit stops the drain and releases the server cursor", async () => {
  const context = new FakeContext([{ ok: 1 }]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }, { _id: 2 }], 5), {}, 2);
  assert.deepEqual(await cursor.toArray(), [{ _id: 1 }, { _id: 2 }]);
  assert.deepEqual(context.sent.map((entry) => entry.command), [{ killCursors: "items", cursors: [5] }]);
});

test("request options reach getMore and killCursors", async () => {
  const context = new FakeContext([nextBatch([{ _id: 2 }], 8), { ok: 1 }]);
  const cursor = new Cursor(context, firstBatch([{ _id: 1 }], 3));
  const controller = new AbortController();
  await cursor.next({ signal: controller.signal, timeoutMS: 250 });
  await cursor.next({ signal: controller.signal, timeoutMS: 250 });
  await cursor.close({ timeoutMS: 50 });
  assert.equal(context.sent[0]?.options?.timeoutMS, 250);
  assert.equal(context.sent[0]?.options?.signal, controller.signal);
  assert.equal(context.sent[1]?.options?.timeoutMS, 50);
});

test("a reply without a cursor is refused", () => {
  const context = new FakeContext([]);
  assert.throws(() => new Cursor(context, { ok: 1 }), /does not carry a cursor/);
});
