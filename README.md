<div align="center">

<h1><img src="assets/banner.png" alt="KryptonDB: local, disposable document databases for MongoDB workflows" width="100%" /></h1>

![CI](https://github.com/nhrbuilds/kryptondb-js/actions/workflows/ci.yml/badge.svg)
![npm @nhrbuilds/kryptondb](https://img.shields.io/npm/v/@nhrbuilds/kryptondb)
![npm @nhrbuilds/kryptondb-cli](https://img.shields.io/npm/v/@nhrbuilds/kryptondb-cli)
![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

**Give every test, CI job, and AI coding agent its own temporary database.**

[Install the server](#install-the-server) · [Use the SDK](#use-the-sdk) · [Connection strings](#connection-strings-and-options) · [Development](#development)

<p><sub>Open source · v1.2.0 · For disposable development data</sub></p>

</div>

Node.js packages for [KryptonDB](https://github.com/nhrbuilds/kryptondb), a
local document database for tests and coding agents. KryptonDB speaks the
MongoDB wire protocol, keeps databases in memory by default, and gives each
test worker or agent its own disposable branch of a template database.

| Package | What it does |
| --- | --- |
| [`@nhrbuilds/kryptondb-cli`](packages/cli) | Installs the KryptonDB server binary from the matching GitHub release and runs it as `kryptondb`. |
| [`@nhrbuilds/kryptondb`](packages/sdk) | A typed OP_MSG client: databases, collections, cursors, aggregation, indexes, and branches. |

Both packages share the server's version, so `1.2.x` installs and talks to
the `1.2.x` release.

## Install the server

```bash
npm i -g @nhrbuilds/kryptondb-cli
kryptondb --version
kryptondb run --port 27017 --no-socket
```

Without a global install:

```bash
npx @nhrbuilds/kryptondb-cli --version
```

The installer downloads the release archive for this platform, for example
`kryptondb-1.2.0-linux-x86_64.tar.gz` - the form is
`kryptondb-<version>-<os>-<arch>`, with `os` one of `linux`, `darwin`, or
`windows`, `arch` one of `x86_64` or `aarch64`, and a `.zip` on Windows - from
the [releases page](https://github.com/nhrbuilds/kryptondb/releases), verifies
its published SHA-256 checksum, and only then places it in `~/.local/bin`
(`%LOCALAPPDATA%\kryptondb\bin` on Windows).

These are **installer and wrapper** settings, not flags of the `kryptondb`
command, which forwards everything else it is given to the server binary:

```bash
node packages/cli/install.mjs --dir /opt/kryptondb/bin   # choose the directory
node packages/cli/install.mjs --version v1.2.0           # install a specific release
INSTALL_BIN=/opt/kryptondb/bin node packages/cli/install.mjs   # same as --dir
KRYPTONDB_SKIP_DOWNLOAD=1 node packages/cli/install.mjs  # offline: leave an install alone
KRYPTONDB_BIN=/opt/kryptondb/bin/kryptondb kryptondb run   # run one binary
```

If the command is run before the postinstall step has installed a binary (for
example with `--ignore-scripts`), it installs one on first use. With
`KRYPTONDB_SKIP_DOWNLOAD` set it reports the missing binary instead of
downloading one.

Supported platforms: Linux and macOS on x64 and arm64, Windows on x64 and
arm64. The SDK requires Node.js 20.19 or later; the CLI installer runs on
Node.js 20 and later.

When the `kryptondb` command has to find an already installed binary, it checks
these directories in order and runs the first `kryptondb` (`kryptondb.exe` on
Windows) it finds:

1. `$INSTALL_BIN`, when set
2. `~/.local/bin` on Linux and macOS, `%LOCALAPPDATA%\kryptondb\bin` on Windows
3. `~/.kryptondb/bin`
4. `%LOCALAPPDATA%\kryptondb` on Windows

Duplicate directories are dropped.

## Use the SDK

```bash
npm i @nhrbuilds/kryptondb
```

```ts
import { KryptonClient } from "@nhrbuilds/kryptondb";

const client = await KryptonClient.connect("mongodb://127.0.0.1:27017/app");
const users = client.db("app").collection("users");

await users.insertOne({ email: "ada@example.com", plan: "pro" });
await users.createIndex({ email: 1 }, { unique: true });

const pro = await users.find({ plan: "pro" }, { sort: { email: 1 } }).then((c) => c.toArray());

const totals = await (
  await users.aggregate([{ $group: { _id: "$plan", count: { $sum: 1 } } }])
).toArray();

await client.close();
```

A branch per test worker keeps suites isolated:

```ts
const branch = `test_${process.pid}`;
await client.admin.forkDatabase("app_template", branch, { ttlMillis: 5 * 60_000 });
const db = client.db(branch);
// ... run the suite against `db`, then:
await client.admin.dropFork(branch);
```

The SDK has one runtime dependency, `bson`. It opens TCP or local-socket
connections (Unix socket or Windows named pipe, percent-encoded in the URI),
correlates replies by request id, queues one request per connection, and
supports per-request timeouts and `AbortSignal`. Errors carry the server's
numeric code and `codeName`, including `11000` for a duplicate key.

The package entry point also exports:

- `parseUri(uri)` and `ACCEPTED_OPTIONS` - the parser behind
  `KryptonClient.connect`, and the options it reads (`connectTimeoutMS`,
  `socketTimeoutMS`, `appName`).
- `InvalidUriError` - a `TypeError` for a URI the client refuses: TLS,
  authentication, cluster topology options, or credentials in the userinfo.
- `KryptonProtocolError` - a reply frame the client cannot parse - and
  `isDuplicateKeyError(error)` for `11000`/`11001`.
- `Db.listCollections()` and `KryptonClient.listDatabases()`.
- The BSON values the SDK re-exports: `ObjectId`, `Binary`, `Long`,
  `Decimal128`, `Timestamp`, and the `Document` type.
- `await using client` through `Symbol.asyncDispose`, where the runtime
  supports it (Node.js 24+).

## Connection strings and options

```
mongodb://127.0.0.1:27017/app?connectTimeoutMS=1000&socketTimeoutMS=5000
mongodb://[::1]:27017/app
mongodb://[fe80::1%25eth0]:27017/app
mongodb://%2Ftmp%2Fkryptondb.sock/app
mongodb://%5C%5C.%5Cpipe%5Ckryptondb/app
mongodb://127.0.0.1:27017,127.0.0.1:27018/app
```

The options this client reads are `connectTimeoutMS` (opening a socket and
completing the handshake), `socketTimeoutMS` (each command; `0` disables the
limit), and `appName` (reported in the handshake). A URI that lists more than
one host is tried in order until one answers. Options that would promise
something the server cannot do are refused rather than ignored: `tls`, `ssl`,
`tlsCAFile`, `tlsCertificateKeyFile`, `tlsAllowInvalidCertificates`,
`tlsInsecure`, `authSource`, `authMechanism`, `replicaSet`,
`directConnection`, `loadBalanced`, and any credentials in the userinfo.
KryptonDB is a loopback-only server with no TLS and no authentication, so a
URI copied from a production cluster fails loudly instead of connecting in
plaintext. A `kryptondb://` URI is accepted as an alias for `mongodb://`;
`mongodb+srv://` is refused, because it names a DNS seed list rather than one
host.

## Windows notes

- The installer puts the binary in `%LOCALAPPDATA%\kryptondb\bin`; the
  command is `kryptondb.exe`.
- The server's default local pipe is `\\.\pipe\kryptondb`, so its URI is
  `mongodb://%5C%5C.%5Cpipe%5Ckryptondb/app` (percent-encoded). Pass
  `--socket <path>` to the server to use a different pipe. On Linux and macOS
  the equivalent is a Unix socket, for example
  `mongodb://%2Ftmp%2Fkryptondb.sock/app`.
- The Windows release asset is a `.zip`, which the installer unpacks itself.
  A `.tar.gz` is unpacked with the platform `tar`: Windows 10 and later ship
  bsdtar, older shells may not have one.
- The wrapper also searches `%LOCALAPPDATA%\kryptondb` (see the search order
  above).

## Troubleshooting

**`checksum mismatch for <asset>: the release says <expected>, the download hashes to <actual>; refusing to install it`**

The downloaded archive does not match the release's published SHA-256, so the
installer will not run it. Retry the install; if it keeps failing, the
download or the release asset is suspect.

**`KryptonDB has no release binary for <platform>/<arch>; supported: linux and darwin on x64/arm64, windows on x64/arm64`**

The release has no archive for this OS and architecture. Use a supported
platform, or run the server from source.

**`no KryptonDB binary found and KRYPTONDB_SKIP_DOWNLOAD is set; looked in <directories>`**

`KRYPTONDB_SKIP_DOWNLOAD` is set (often globally in CI) and no binary is in the
search order above. Unset it for one install, run
`node packages/cli/install.mjs` explicitly, or point `KRYPTONDB_BIN` at an
existing binary.

**`could not extract <archive>: <detail>`**

The `.tar.gz` is unpacked with the platform `tar`. Install one (Windows 10 and
later ship bsdtar) or use the `.zip` asset, which the installer reads itself.

**The client cannot connect to the local server**

Match the URI to the platform: a Unix socket on Linux and macOS
(`mongodb://%2Ftmp%2Fkryptondb.sock/app`), a named pipe on Windows
(`mongodb://%5C%5C.%5Cpipe%5Ckryptondb/app`). A TCP URI
(`mongodb://127.0.0.1:27017/app`) works on both when the server runs with
`--port`.

## Offline CI

`KRYPTONDB_SKIP_DOWNLOAD=1` keeps the CLI's postinstall step from downloading
anything. Install the server once, explicitly, and point the tests at it:

```yaml
env:
  KRYPTONDB_SKIP_DOWNLOAD: "1"        # npm ci installs no binary

steps:
  - run: npm ci
  - run: node packages/cli/install.mjs --dir "$RUNNER_TEMP/kryptondb"
  - run: npm run test:integration
    env:
      KRYPTONDB_BIN: ${{ runner.temp }}/kryptondb/kryptondb
```

When a binary is already on the machine (a cached install, or one in the
image), set `KRYPTONDB_BIN` and drop the install step.

## Development

```bash
npm ci
npm run typecheck
npm test                      # unit tests, no server needed
npm run test:integration      # needs a KryptonDB binary (see below)
npm run pack                  # build both tarballs
npm run version:check         # packages agree and match a server release tag
npm run release:dry           # rehearse both publishes without uploading
npm run release               # publish the CLI, then the SDK (see docs/publishing.md)
npm run release:cli           # publish only the CLI installer
npm run release:sdk           # publish only the SDK
```

The release scripts publish both workspaces from the repository root, so run
`npm ci` first. Release notes are in [CHANGELOG.md](CHANGELOG.md).

The integration tests start a real server on a free port. Point them at a
binary with `KRYPTONDB_BIN`, or install one with the CLI package:

```bash
node packages/cli/install.mjs --dir ~/.local/bin
KRYPTONDB_BIN=~/.local/bin/kryptondb npm run test:integration
```

## Licence and affiliation

Apache-2.0. KryptonDB is an independent project: it is not affiliated with,
endorsed by, or sponsored by MongoDB, Inc. See [NOTICE](NOTICE) and
[SECURITY.md](SECURITY.md).

Server documentation, the user guide, and the changelog live in the
[KryptonDB repository](https://github.com/nhrbuilds/kryptondb).
