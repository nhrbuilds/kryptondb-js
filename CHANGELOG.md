# Changelog

All notable changes to the KryptonDB Node.js packages are recorded here.
The packages track the KryptonDB server release they are published with, so a
`1.2.x` package version installs the `1.2.x` server release.

## Unreleased

### Documentation

- Banner and badges (CI, npm, Apache-2.0) on the root README and both package
  READMEs, with the banner committed as `assets/banner.png` and referenced by
  absolute URL where npm renders the page.
- Audited all three READMEs against the sources: corrected the
  installer/wrapper examples, and documented connection strings, Windows
  notes, troubleshooting, offline CI, the binary search order, and the rest of
  the SDK surface.
- Added `CONTRIBUTING.md`.

### `@nhrbuilds/kryptondb` (SDK)

- `InvalidUriError` is exported from the package index.
- The reconnect abort test is deterministic: it holds the handshake, aborts
  while it is in flight, and requires `AbortError` without a wall-clock bound.
  An abort during a handshake takes effect once the handshake completes.

### `@nhrbuilds/kryptondb-cli` (installer)

- The `latest` release lookup sends `GITHUB_TOKEN` (or `GH_TOKEN`) when one is
  set, to avoid GitHub API rate limits. Asset downloads never carry it.

### CI

- The `pack` job no longer runs `npm publish --dry-run`, which fails once the
  version is published; the tarball build and `check-tarballs.mjs` remain the
  packaging gate.
- The `integration` job passes `GITHUB_TOKEN` to the server install step.

## 1.2.0

First publish of `@nhrbuilds/kryptondb` and `@nhrbuilds/kryptondb-cli`.

### `@nhrbuilds/kryptondb` (SDK)

- OP_MSG wire client: header framing, kind-0 body sections, request-id
  correlation, a single in-flight request per connection with a queue, and
  per-request timeouts with `AbortSignal` support.
- A declared frame length is checked against the 48 MB wire cap before any of
  its bytes are buffered, and incoming bytes are held as the chunks the socket
  delivered, so a hostile or broken peer cannot make the client hold more than
  one frame or copy a reply once per chunk.
- A command's size is measured before it is encoded. The `bson` writer
  truncates a document past its internal buffer instead of failing, so the
  client refuses anything over the server's 16,777,216-byte per-document limit
  with an error that names the size, rather than sending a short document.
- `insertMany` splits documents across as many `insert` commands as the byte
  and 100,000-document batch limits require, and reports a `writeErrors[].index`
  as the caller's own index. `ordered: true` stops at the first failing command;
  `ordered: false` attempts every command and merges the failures.
- A reply whose `responseTo` names a different request is a protocol error
  instead of a timeout, and an abort that lands during a reconnect is no longer
  lost.
- URI parsing for TCP `host:port`, bracketed IPv6 literals (including
  link-local zone indexes), percent-encoded Unix socket paths, and Windows
  named pipes, with `connectTimeoutMS`, `socketTimeoutMS`, and `appName`; a
  multi-host URI is tried in order until one host answers.
- Options the server cannot honour are refused rather than ignored: TLS,
  authentication, replica-set, load-balanced, and `directConnection` options,
  and credentials in the userinfo, all raise `InvalidUriError` because
  KryptonDB is a loopback-only server with no TLS and no authentication.
- `appName` reaches the server as `client.application.name` in the handshake.
- `KryptonClient`, `Db`, and `Collection` with insert, find, findOne, update,
  delete, count, aggregate, and index creation; every collection method and
  cursor method accepts `signal` and `timeoutMS`.
- Server cursors exposed as an async iterator with `next()`, `toArray()`,
  `close()` (which sends `killCursors`), and `for await` support. A caller-set
  `limit` that stops a drain releases the server cursor rather than leaking it.
- Admin surface: `listDatabases`, `dropDatabase`, `forkDatabase` (with
  `ttlMillis` and `graceMillis`), `listForks`, `runtimeStatus`, and
  `sealDatabase`.
- Errors carry the server's numeric code and `codeName` (`KryptonError`), and
  connection failures surface as `KryptonConnectionError`.
- Requires Node.js 20.19 or later. The published tarball carries `LICENSE` and
  `NOTICE`.

### `@nhrbuilds/kryptondb-cli` (installer)

- Downloads the matching `nhrbuilds/kryptondb` GitHub release archive and
  verifies its published SHA-256 checksum before installing; a missing or
  malformed checksum refuses the install, and a failed download or checksum
  leaves the previous install untouched.
- Atomic install (temporary file plus rename), and upgrade-safe replacement of
  `LICENSE`, `NOTICE`, and `THIRD-PARTY-LICENSES`.
- A `.zip` archive is read in-process and every entry path is validated
  against the install directory; a `.tar.gz` is extracted with the platform
  `tar`.
- `--version`, `--dir`, and the `INSTALL_BIN` environment variable choose the
  release and install directory; both tag spellings (`1.2.0` and `v1.2.0`) are
  tried, because the package carries the bare version while the release tag is
  prefixed. `KRYPTONDB_SKIP_DOWNLOAD=1` skips the download for offline CI.
- `kryptondb` shim that runs the installed binary, installing it on first use
  when the postinstall step did not run.
- The published tarball carries `LICENSE` and `NOTICE`.
