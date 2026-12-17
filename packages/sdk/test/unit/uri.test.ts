import assert from "node:assert/strict";
import { test } from "node:test";

import { InvalidUriError, parseUri } from "../../src/uri.js";

test("tcp host:port and the default port", () => {
  const parsed = parseUri("mongodb://127.0.0.1:27018/app?connectTimeoutMS=250");
  assert.deepEqual(parsed.endpoints, [{ kind: "tcp", host: "127.0.0.1", port: 27018 }]);
  assert.equal(parsed.database, "app");
  assert.equal(parsed.connectTimeoutMS, 250);
  assert.equal(parsed.socketTimeoutMS, 30_000);

  assert.deepEqual(parseUri("mongodb://localhost").endpoints, [
    { kind: "tcp", host: "localhost", port: 27017 },
  ]);
  assert.equal(parseUri("mongodb://localhost").database, undefined);
});

test("bracketed IPv6 literals, with and without a port", () => {
  assert.deepEqual(parseUri("mongodb://[::1]:27017/db").endpoints, [
    { kind: "tcp", host: "::1", port: 27017 },
  ]);
  assert.deepEqual(parseUri("mongodb://[fe80::1]").endpoints, [
    { kind: "tcp", host: "fe80::1", port: 27017 },
  ]);
  assert.throws(() => parseUri("mongodb://::1:27017"), InvalidUriError);
  assert.throws(() => parseUri("mongodb://[::1"), InvalidUriError);
  assert.throws(() => parseUri("mongodb://[::zz]"), InvalidUriError);
});

test("zone-indexed IPv6 literals are accepted in both spellings", () => {
  assert.deepEqual(parseUri("mongodb://[fe80::1%25eth0]:27017/app").endpoints, [
    { kind: "tcp", host: "fe80::1%eth0", port: 27017 },
  ]);
  assert.deepEqual(parseUri("mongodb://[fe80::1%eth0]/app").endpoints, [
    { kind: "tcp", host: "fe80::1%eth0", port: 27017 },
  ]);
  assert.deepEqual(parseUri("mongodb://[::1%25lo]").endpoints, [
    { kind: "tcp", host: "::1%lo", port: 27017 },
  ]);
});

test("invalid IPv6 literals are refused", () => {
  for (const uri of [
    "mongodb://[fe80::1%]:27017",
    "mongodb://[%eth0]",
    "mongodb://[fe80::1%eth 0]",
    "mongodb://[fe80::1%eth/0]",
    "mongodb://[1.2.3.4]",
    "mongodb://[fe80::1]x",
  ]) {
    assert.throws(() => parseUri(uri), InvalidUriError, uri);
  }
});

test("percent-encoded Unix socket paths", () => {
  const parsed = parseUri("mongodb://%2Ftmp%2Fkryptondb.sock/app");
  assert.deepEqual(parsed.endpoints, [{ kind: "unix", path: "/tmp/kryptondb.sock" }]);
  assert.equal(parsed.database, "app");

  assert.deepEqual(parseUri("mongodb://%2Ftmp%2Fkryptondb-1.sock").endpoints, [
    { kind: "unix", path: "/tmp/kryptondb-1.sock" },
  ]);
});

test("Windows named pipes in their encoded and escaped forms", () => {
  assert.deepEqual(parseUri("mongodb://%5C%5C.%5Cpipe%5Ckryptondb").endpoints, [
    { kind: "pipe", path: "\\\\.\\pipe\\kryptondb" },
  ]);
  assert.deepEqual(parseUri("mongodb://%2F%2F.%2Fpipe%2Fkryptondb").endpoints, [
    { kind: "pipe", path: "\\\\.\\pipe\\kryptondb" },
  ]);
});

test("query options are decoded, and the two timeouts are validated", () => {
  const parsed = parseUri("mongodb://localhost:27017?socketTimeoutMS=1500&connectTimeoutMS=0&appName=a%20b");
  assert.equal(parsed.socketTimeoutMS, 1500);
  assert.equal(parsed.connectTimeoutMS, 0);
  assert.equal(parsed.appName, "a b");
  assert.deepEqual(parsed.options, {
    socketTimeoutMS: "1500",
    connectTimeoutMS: "0",
    appName: "a b",
  });

  assert.throws(() => parseUri("mongodb://localhost/?socketTimeoutMS=-1"), InvalidUriError);
  assert.throws(() => parseUri("mongodb://localhost/?socketTimeoutMS=soon"), InvalidUriError);
  assert.throws(() => parseUri("mongodb://localhost/?connectTimeoutMS="), InvalidUriError);
  assert.throws(() => parseUri("mongodb://localhost/?noEquals"), InvalidUriError);
});

test("options the server cannot honour are refused, not ignored", () => {
  const cases: Array<[string, RegExp]> = [
    ["tls=true", /'tls'.*no TLS listener/],
    ["ssl=true", /'ssl'.*no TLS listener/],
    ["tlsCAFile=/etc/ca.pem", /'tlsCAFile'.*no TLS listener/],
    ["tlsCertificateKeyFile=/etc/key.pem", /'tlsCertificateKeyFile'.*no TLS listener/],
    ["authSource=admin", /'authSource'.*no authentication/],
    ["authMechanism=SCRAM-SHA-256", /'authMechanism'.*no authentication/],
    ["replicaSet=rs0", /'replicaSet'.*single server/],
    ["directConnection=true", /'directConnection'.*single server/],
    ["loadBalanced=true", /'loadBalanced'.*single server/],
  ];
  for (const [option, message] of cases) {
    assert.throws(() => parseUri(`mongodb://127.0.0.1:27017/app?${option}`), message, option);
  }
});

test("credentials are refused rather than silently dropped", () => {
  assert.throws(() => parseUri("mongodb://user:secret@localhost:27017/app"), /no authentication/);
  assert.throws(() => parseUri("mongodb://user@localhost:27017/app"), /no authentication/);
});

test("several hosts are kept in order", () => {
  const parsed = parseUri("mongodb://a:27017,b:27018/app");
  assert.deepEqual(parsed.endpoints, [
    { kind: "tcp", host: "a", port: 27017 },
    { kind: "tcp", host: "b", port: 27018 },
  ]);
});

test("malformed strings are refused with a clear message", () => {
  assert.throws(() => parseUri(""), /empty/);
  assert.throws(() => parseUri("127.0.0.1:27017"), /mongodb:\/\//);
  assert.throws(() => parseUri("mongodb+srv://cluster.example.com/app"), /mongodb\+srv/);
  assert.throws(() => parseUri("http://localhost/app"), /scheme/);
  assert.throws(() => parseUri("mongodb://localhost:99999"), /out of range/);
  assert.throws(() => parseUri("mongodb://localhost:abc"), /invalid port/);
  assert.throws(() => parseUri("mongodb://%zz/app"), /percent-encoding/);
  assert.throws(() => parseUri("mongodb://localhost/a/b"), /at most one database/);
  assert.throws(() => parseUri("mongodb://localhost/bad.name"), /invalid database name/);
  assert.throws(() => parseUri("mongodb://localhost/app db"), /whitespace/);
  assert.throws(() => parseUri("mongodb://"), /host/);
});

test("the kryptondb scheme is an alias for mongodb", () => {
  assert.deepEqual(parseUri("kryptondb://127.0.0.1:27017/app").endpoints, [
    { kind: "tcp", host: "127.0.0.1", port: 27017 },
  ]);
});

test("InvalidUriError is exported from the package index", async () => {
  const index = await import("../../src/index.js");
  assert.equal(index.InvalidUriError, InvalidUriError);
});
