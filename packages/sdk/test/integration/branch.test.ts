import assert from "node:assert/strict";
import { after, before, describe, it, test } from "node:test";

import { KryptonClient } from "../../src/client.js";
import { KryptonError } from "../../src/errors.js";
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

suite("branches (forks) against a live KryptonDB server", () => {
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

  it("forks a template, and the branch's writes stay in the branch", async () => {
    const template = uniqueDatabase("template");
    const branch = uniqueDatabase("branch");
    const templateDb = client.db(template);
    await templateDb.collection("items").insertMany([
      { _id: 1, name: "shared" },
      { _id: 2, name: "shared" },
    ]);

    const result = await client.admin.forkDatabase(template, branch, { ttlMillis: 60_000 });
    assert.equal(result.forked, true);
    assert.equal(result.source, template);
    assert.equal(result.target, branch);

    const branchDb = client.db(branch);
    assert.equal(await branchDb.collection("items").countDocuments(), 2);
    await branchDb.collection("items").insertOne({ _id: 3, name: "branch-only" });
    assert.equal(await branchDb.collection("items").countDocuments(), 3);
    assert.equal(await templateDb.collection("items").countDocuments(), 2);

    const forks = await client.admin.listForks();
    const entry = forks.find((fork) => fork.name === branch);
    assert.ok(entry, "listForks should report the branch");
    assert.equal(entry.documents, 3);
    assert.ok(entry.ttlSecsRemaining !== undefined && entry.ttlSecsRemaining > 0);

    await client.admin.dropFork(branch);
    assert.equal((await client.admin.listForks()).some((fork) => fork.name === branch), false);
    await client.admin.dropDatabase(template);
  });

  it("seals a template so writes are refused, and unseals it again", async () => {
    const template = uniqueDatabase("sealed");
    const db = client.db(template);
    await db.collection("items").insertOne({ _id: 1 });

    assert.equal(await client.admin.sealDatabase(template, true), true);
    assert.equal(await client.admin.sealDatabase(template, true), true, "a sealed database stays sealed");

    await assert.rejects(db.collection("items").insertOne({ _id: 2 }), (error: unknown) => {
      assert.ok(error instanceof KryptonError);
      assert.equal(error.code, 13);
      assert.match(error.message, /sealed/);
      return true;
    });

    // Reads and forks still work on a sealed template.
    assert.equal(await db.collection("items").countDocuments(), 1);
    const branch = uniqueDatabase("sealed-branch");
    await client.admin.forkDatabase(template, branch);
    assert.equal(await client.db(branch).collection("items").countDocuments(), 1);

    assert.equal(await client.admin.sealDatabase(template, false), true);
    await db.collection("items").insertOne({ _id: 2 });
    assert.equal(await db.collection("items").countDocuments(), 2);

    await client.admin.dropDatabase(branch);
    await client.admin.dropDatabase(template);
  });

  it("reports runtime status with the branch's own size", async () => {
    const template = uniqueDatabase("status");
    const db = client.db(template);
    await db.collection("items").insertMany([{ _id: 1 }, { _id: 2 }]);

    const status = await client.admin.runtimeStatus();
    assert.equal(status.ok, 1);
    assert.ok(Array.isArray(status.databases));
    const entry = (status.databases as Array<{ name: string; documents: number }>).find(
      (database) => database.name === template,
    );
    assert.ok(entry !== undefined);
    assert.equal(entry.documents, 2);
    assert.equal(typeof status.runtimeBytes, "number");

    await client.admin.dropDatabase(template);
  });

  it("drops a database through the admin surface", async () => {
    const name = uniqueDatabase("drop");
    await client.db(name).collection("items").insertOne({ _id: 1 });
    await client.admin.dropDatabase(name);
    assert.equal(await client.db(name).collection("items").countDocuments(), 0);
  });
});
