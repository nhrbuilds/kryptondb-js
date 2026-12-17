import assert from "node:assert/strict";
import { after, before, describe, it, test } from "node:test";

import { KryptonClient } from "../../src/client.js";
import { KryptonConnectionError, KryptonError, isDuplicateKeyError } from "../../src/errors.js";
import {
  findServerBinary,
  missingBinaryMessage,
  startServer,
  uniqueDatabase,
  type TestServer,
} from "./harness.js";

const hasBinary = findServerBinary() !== undefined;
const suite = hasBinary ? describe : describe.skip;

if (!hasBinary) {
  // A skipped suite is a green job with no coverage: say so loudly instead.
  test("the integration suite has a KryptonDB server to run against", () => {
    assert.fail(missingBinaryMessage());
  });
}

suite("SDK against a live KryptonDB server", () => {
  let server: TestServer;
  let client: KryptonClient;

  before(async () => {
    server = await startServer();
    client = await KryptonClient.connect(server.uri);
  });

  after(async () => {
    await client?.close();
    await server?.stop();
  });

  it("handshakes and reports the server's wire limits", () => {
    const info = client.serverInfo;
    assert.ok(info !== undefined);
    assert.equal(info.ok, 1);
    assert.equal(info.maxBsonObjectSize, 16_777_216);
    assert.equal(info.maxWireVersion, 29);
    assert.equal(info.isWritablePrimary, true);
  });

  it("inserts one document and reads it back", async () => {
    const db = client.db(uniqueDatabase("crud"));
    const items = db.collection<{ _id?: number; name: string; qty: number }>("items");
    const result = await items.insertOne({ name: "bolt", qty: 3 });
    assert.equal(result.acknowledged, true);
    assert.ok(result.insertedId !== undefined);

    const found = await items.findOne({ name: "bolt" });
    assert.ok(found !== null);
    assert.equal(found.name, "bolt");
    assert.equal(found.qty, 3);
    assert.deepEqual(found._id, result.insertedId);

    assert.equal(await items.findOne({ name: "nothing" }), null);
    await db.dropDatabase();
  });

  it("inserts many documents and counts them", async () => {
    const db = client.db(uniqueDatabase("crud"));
    const items = db.collection("items");
    const result = await items.insertMany([
      { _id: 1, n: 1 },
      { _id: 2, n: 2 },
      { _id: 3, n: 3 },
    ]);
    assert.equal(result.insertedCount, 3);
    assert.deepEqual(result.insertedIds, { 0: 1, 1: 2, 2: 3 });

    assert.equal(await items.countDocuments(), 3);
    assert.equal(await items.countDocuments({ n: { $gte: 2 } }), 2);
    assert.equal(await items.countDocuments({}, { limit: 1 }), 1);
    await db.dropDatabase();
  });

  it("inserts 60,000 documents across several commands", async () => {
    const db = client.db(uniqueDatabase("bulk"));
    const items = db.collection("items");
    const documents = Array.from({ length: 60_000 }, (_, index) => ({
      _id: index,
      name: `user-${index}`,
      email: `user${index}@example.com`,
      score: index % 100,
      blob: "x".repeat(800),
    }));
    const result = await items.insertMany(documents);
    assert.equal(result.insertedCount, 60_000);
    assert.equal(await items.countDocuments(), 60_000);
    assert.deepEqual(await items.findOne({ _id: 59_999 }, { projection: { _id: 1 } }), { _id: 59_999 });
    await db.dropDatabase();
  });

  it("reports the caller's index when a duplicate lands in a later command", async () => {
    const db = client.db(uniqueDatabase("chunks"));
    const users = db.collection("users");
    await users.createIndex({ email: 1 }, { unique: true });
    await users.insertOne({ _id: 1, email: "taken@example.com" });

    const documents = Array.from({ length: 20 }, (_, index) => ({
      _id: 100 + index,
      email: index === 15 ? "taken@example.com" : `user${index}@example.com`,
      pad: "x".repeat(200),
    }));

    await assert.rejects(
      users.insertMany(documents, { maxBatchBytes: 2_000 }),
      (error: unknown) => {
        assert.ok(error instanceof KryptonError);
        assert.equal(error.code, 11000);
        assert.equal(error.index, 15);
        return true;
      },
    );
    assert.equal(await users.countDocuments(), 16, "ordered insert stops at the failing command");
    await db.dropDatabase();
  });

  it("collects every duplicate index when the insert is unordered", async () => {
    const db = client.db(uniqueDatabase("chunks-unordered"));
    const users = db.collection("users");
    await users.createIndex({ email: 1 }, { unique: true });
    await users.insertOne({ _id: 1, email: "dup@example.com" });
    const documents = Array.from({ length: 20 }, (_, index) => ({
      _id: 100 + index,
      email: index === 3 || index === 17 ? "dup@example.com" : `user${index}@example.com`,
      pad: "x".repeat(200),
    }));
    await assert.rejects(
      users.insertMany(documents, { maxBatchBytes: 2_000, ordered: false }),
      (error: unknown) => {
        assert.ok(error instanceof KryptonError);
        assert.equal(error.index, 3);
        const errors = error.reply.writeErrors as Array<{ index: number }>;
        assert.deepEqual(errors.map((entry) => entry.index), [3, 17]);
        return true;
      },
    );
    assert.equal(await users.countDocuments(), 19, "every other document was written");
    await db.dropDatabase();
  });

  it("refuses a single document past the server's limit before sending it", async () => {
    const db = client.db(uniqueDatabase("oversize"));
    const items = db.collection("items");
    await assert.rejects(
      items.insertMany([{ _id: 1 }, { _id: 2, payload: "x".repeat(17 * 1024 * 1024) }]),
      (error: unknown) => {
        assert.ok(error instanceof KryptonError);
        assert.match(error.message, /document 1 encodes to \d+ bytes/);
        assert.equal(error.code, 10334);
        return true;
      },
    );
    assert.equal(await items.countDocuments(), 0);
    await db.dropDatabase();
  });

  it("streams a cursor across getMore batches and iterates it with for await", async () => {
    const db = client.db(uniqueDatabase("cursor"));
    const items = db.collection("items");
    await items.insertMany(Array.from({ length: 7 }, (_, index) => ({ _id: index, n: index })));

    const cursor = await items.find({}, { sort: { n: 1 }, batchSize: 3 });
    assert.notEqual(cursor.id, 0, "the server should hold a cursor for a partial batch");
    const collected: number[] = [];
    for (let next = await cursor.next(); next !== null; next = await cursor.next()) {
      collected.push(next.n as number);
    }
    assert.deepEqual(collected, [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(cursor.id, 0);

    const streamed: number[] = [];
    for await (const document of await items.find({}, { sort: { n: 1 }, batchSize: 2 })) {
      streamed.push(document.n as number);
    }
    assert.deepEqual(streamed, [0, 1, 2, 3, 4, 5, 6]);

    const all = await (await items.find({ n: { $lt: 4 } }, { sort: { n: -1 } })).toArray();
    assert.deepEqual(
      all.map((document) => document.n),
      [3, 2, 1, 0],
    );
    await db.dropDatabase();
  });

  it("close() kills a live server cursor", async () => {
    const db = client.db(uniqueDatabase("kill"));
    const items = db.collection("items");
    await items.insertMany(Array.from({ length: 4 }, (_, index) => ({ _id: index })));

    const cursor = await items.find({}, { batchSize: 1 });
    const id = cursor.id;
    assert.notEqual(id, 0);
    await cursor.close();
    assert.equal(cursor.id, 0);

    await assert.rejects(db.command({ getMore: id, collection: "items" }), (error: unknown) => {
      assert.ok(error instanceof KryptonError);
      assert.equal(error.code, 43);
      return true;
    });
    await db.dropDatabase();
  });

  it("updates, upserts and deletes documents", async () => {
    const db = client.db(uniqueDatabase("write"));
    const items = db.collection("items");
    await items.insertMany([
      { _id: 1, kind: "a", n: 1 },
      { _id: 2, kind: "a", n: 2 },
      { _id: 3, kind: "b", n: 3 },
    ]);

    const one = await items.updateOne({ _id: 1 }, { $set: { n: 10 } });
    assert.equal(one.matchedCount, 1);
    assert.equal(one.modifiedCount, 1);
    assert.equal(one.upsertedId, null);

    const many = await items.updateMany({ kind: "a" }, { $inc: { n: 100 } });
    assert.equal(many.matchedCount, 2);
    assert.equal(many.modifiedCount, 2);

    const upsert = await items.updateOne({ _id: 4 }, { $set: { kind: "c", n: 4 } }, { upsert: true });
    assert.equal(upsert.upsertedId, 4);
    assert.equal(await items.countDocuments(), 4);

    const deleted = await items.deleteOne({ kind: "b" });
    assert.equal(deleted.deletedCount, 1);
    const deletedMany = await items.deleteMany({ kind: "a" });
    assert.equal(deletedMany.deletedCount, 2);
    assert.equal(await items.countDocuments(), 1);
    await db.dropDatabase();
  });

  it("aggregates with $match and $group", async () => {
    const db = client.db(uniqueDatabase("agg"));
    const sales = db.collection("sales");
    await sales.insertMany([
      { _id: 1, region: "eu", amount: 10 },
      { _id: 2, region: "eu", amount: 5 },
      { _id: 3, region: "us", amount: 7 },
      { _id: 4, region: "us", amount: 1 },
    ]);
    const cursor = await sales.aggregate([
      { $match: { amount: { $gte: 5 } } },
      { $group: { _id: "$region", total: { $sum: "$amount" } } },
      { $sort: { _id: 1 } },
    ]);
    const rows = await cursor.toArray();
    assert.deepEqual(rows, [
      { _id: "eu", total: 15 },
      { _id: "us", total: 7 },
    ]);
    await db.dropDatabase();
  });

  it("creates an index and enforces it with a duplicate-key error", async () => {
    const db = client.db(uniqueDatabase("index"));
    const users = db.collection("users");
    const name = await users.createIndex({ email: 1 }, { unique: true });
    assert.equal(name, "email_1");

    const indexes = await users.listIndexes();
    assert.ok(indexes.some((index) => index.name === "email_1"));

    await users.insertOne({ _id: 1, email: "ada@example.com" });
    await assert.rejects(
      users.insertOne({ _id: 2, email: "ada@example.com" }),
      (error: unknown) => {
        assert.ok(error instanceof KryptonError);
        assert.equal(error.code, 11000);
        assert.equal(error.codeName, "DuplicateKey");
        assert.equal(isDuplicateKeyError(error), true);
        assert.match(error.message, /E11000/);
        return true;
      },
    );
    await assert.rejects(
      users.insertMany([
        { _id: 3, email: "grace@example.com" },
        { _id: 4, email: "grace@example.com" },
      ]),
      (error: unknown) => {
        assert.equal((error as KryptonError).code, 11000);
        assert.equal((error as KryptonError).index, 1);
        return true;
      },
    );
    assert.equal(await users.countDocuments(), 2);
    await db.dropDatabase();
  });

  it("lists databases and collections", async () => {
    const name = uniqueDatabase("list");
    const db = client.db(name);
    await db.collection("widgets").insertOne({ _id: 1 });
    const databases = await client.admin.listDatabases();
    assert.ok(databases.some((entry) => entry.name === name));
    const collections = await db.listCollections();
    assert.ok(collections.some((entry) => entry.name === "widgets"));
    await db.dropDatabase();
    assert.equal(
      (await client.admin.listDatabases()).some((entry) => entry.name === name),
      false,
    );
  });

  it("maps an unknown command to the server's error code", async () => {
    const db = client.db(uniqueDatabase("err"));
    await assert.rejects(db.command({ definitelyNotACommand: 1 }), (error: unknown) => {
      assert.ok(error instanceof KryptonError);
      assert.equal(typeof error.code, "number");
      return true;
    });
  });

  it("connects over a Unix socket when the server binds one", { skip: process.platform === "win32" }, async () => {
    const socketServer = await startServer({ socket: true });
    try {
      assert.ok(socketServer.socketPath !== undefined);
      const socketUri = `mongodb://${encodeURIComponent(socketServer.socketPath as string)}/app`;
      const socketClient = await KryptonClient.connect(socketUri);
      try {
        await socketClient.db(uniqueDatabase("unix")).collection("items").insertOne({ _id: 1 });
        const databases = await socketClient.admin.listDatabases();
        assert.ok(databases.length > 0);
      } finally {
        await socketClient.close();
      }
    } finally {
      await socketServer.stop();
    }
  });

  it("refuses a connection to a port nobody listens on", async () => {
    const port = await closedPort();
    await assert.rejects(
      KryptonClient.connect(`mongodb://127.0.0.1:${port}/app?connectTimeoutMS=500`),
      (error: unknown) => {
        assert.ok(error instanceof KryptonConnectionError);
        assert.match(error.message, /could not connect/);
        return true;
      },
    );
  });
});

async function closedPort(): Promise<number> {
  const net = await import("node:net");
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}
