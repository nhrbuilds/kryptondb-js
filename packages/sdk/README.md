<div align="center">

<h1><img src="https://raw.githubusercontent.com/nhrbuilds/kryptondb-js/main/assets/banner.png" alt="KryptonDB: local, disposable document databases for MongoDB workflows" width="100%" /></h1>

![CI](https://github.com/nhrbuilds/kryptondb-js/actions/workflows/ci.yml/badge.svg)
![npm @nhrbuilds/kryptondb](https://img.shields.io/npm/v/@nhrbuilds/kryptondb)
![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

</div>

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
  timed out; `KryptonProtocolError` covers a reply frame the client cannot
  parse.
- `Db` — `collection(name)`, `command(cmd)`, `dropDatabase`, and
  `listCollections`; `client.listDatabases()` lists every database.
- `parseUri(uri)` and `ACCEPTED_OPTIONS` — the URI parser and the options it
  reads (`connectTimeoutMS`, `socketTimeoutMS`, `appName`).
- `InvalidUriError` — a `TypeError` for a URI the client refuses; it is
  exported from the package index.
- `isDuplicateKeyError(error)` — true for the server's `11000`/`11001`.
- The BSON values the SDK re-exports: `ObjectId`, `Binary`, `Long`,
  `Decimal128`, `Timestamp`, and the `Document` type.
- `Symbol.asyncDispose` on the client, for `await using` where the runtime
  supports it (Node.js 24+).

Every collection method and every cursor method accepts `signal`
(`AbortSignal`) and `timeoutMS` alongside its own options, so a slow query or
a drained cursor can be cancelled:

```ts
const controller = new AbortController();
const cursor = await users.find({ plan: "free" }, { signal: controller.signal, batchSize: 500 });
setTimeout(() => controller.abort(), 5_000);
await cursor.toArray();
```

An abort that lands while a reconnect handshake is in flight is not lost: the
command rejects with `AbortError`, but it takes effect once the handshake
completes or reaches `connectTimeoutMS`.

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
answers. A `kryptondb://` URI is an alias for `mongodb://`.

KryptonDB has no TLS and no authentication, so options that would promise
either -- `tls`, `ssl`, `tlsCAFile`, `tlsCertificateKeyFile`,
`tlsAllowInvalidCertificates`, `tlsInsecure`, `authSource`, `authMechanism` --
and topology options for clusters -- `replicaSet`, `directConnection`,
`loadBalanced` -- are refused with an `InvalidUriError` (exported from the
package index), as are credentials in the userinfo. Anything else in the query
string is ignored.

Apache-2.0. Not affiliated with MongoDB, Inc.; see
[LICENSE](https://github.com/nhrbuilds/kryptondb-js/blob/main/LICENSE),
[NOTICE](https://github.com/nhrbuilds/kryptondb-js/blob/main/NOTICE),
[CHANGELOG.md](https://github.com/nhrbuilds/kryptondb-js/blob/main/CHANGELOG.md),
and [docs/publishing.md](https://github.com/nhrbuilds/kryptondb-js/blob/main/docs/publishing.md)
for releasing the package.
