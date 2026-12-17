# @nhrbuilds/kryptondb

Node.js SDK for [KryptonDB](https://github.com/nhrbuilds/kryptondb), a local
document database for tests and coding agents. It speaks the OP_MSG wire
protocol directly, has one dependency (`bson`), and gives each test worker
its own disposable branch of a template database.

```bash
npm i @nhrbuilds/kryptondb
```

Requires Node.js 20.19 or later.

```ts
import { KryptonClient } from "@nhrbuilds/kryptondb";

const client = await KryptonClient.connect("mongodb://127.0.0.1:27017/app");
const users = client.db("app").collection("users");

await users.insertOne({ email: "ada@example.com" });
console.log(await users.findOne({ email: "ada@example.com" }));

for await (const user of await users.find({}, { sort: { email: 1 }, batchSize: 100 })) {
  console.log(user.email);
}
await client.close();
```

## API

- `KryptonClient.connect(uri, options?)` — open a connection and complete the
  `hello` handshake. `command(db, cmd, { timeoutMS, signal })` runs one
  command; `db(name)` returns a `Db`.
- `Collection` — `insertOne`, `insertMany`, `findOne`, `find`, `updateOne`,
  `updateMany`, `deleteOne`, `deleteMany`, `countDocuments`, `aggregate`,
  `createIndex`, `listIndexes`, `drop`.
- `Cursor` — `next()`, `toArray()`, `close()` (sends `killCursors`), and
  `for await`.
- `client.admin` — `listDatabases`, `dropDatabase`, `forkDatabase`,
  `dropFork`, `listForks`, `runtimeStatus`, `sealDatabase`.
- `KryptonError` carries the server's `code` and `codeName`;
  `KryptonConnectionError` covers a socket that could not be opened, died, or
  timed out.

Every collection method and every cursor method accepts `signal`
(`AbortSignal`) and `timeoutMS` alongside its own options, so a slow query or
a drained cursor can be cancelled:

```ts
const controller = new AbortController();
const cursor = await users.find({ plan: "free" }, { signal: controller.signal, batchSize: 500 });
setTimeout(() => controller.abort(), 5_000);
await cursor.toArray();
```

## Connection strings

```
mongodb://127.0.0.1:27017/app?connectTimeoutMS=1000&socketTimeoutMS=5000
mongodb://[::1]:27017/app
mongodb://[fe80::1%25eth0]:27017/app
mongodb://%2Ftmp%2Fkryptondb.sock/app
mongodb://%5C%5C.%5Cpipe%5Ckryptondb/app
mongodb://127.0.0.1:27017,127.0.0.1:27018/app
```

Accepted options: `connectTimeoutMS`, `socketTimeoutMS` (0 disables the
per-command limit), and `appName`, which the handshake reports as
`client.application.name`. A multi-host URI is tried in order until one host
answers.

KryptonDB has no TLS and no authentication, so options that would promise
either -- `tls`, `ssl`, `tlsCAFile`, `tlsCertificateKeyFile`,
`tlsAllowInvalidCertificates`, `tlsInsecure`, `authSource`, `authMechanism` --
and topology options for clusters -- `replicaSet`, `directConnection`,
`loadBalanced` -- are refused with a `TypeError` named `InvalidUriError`, as
are credentials in the userinfo. Anything else in the query string is ignored.

Apache-2.0. Not affiliated with MongoDB, Inc.; see the
[repository](https://github.com/nhrbuilds/kryptondb-js) for the full notice.
