# @nhrbuilds/kryptondb-cli

Installs and runs [KryptonDB](https://github.com/nhrbuilds/kryptondb), a local
document database for tests and coding agents.

```bash
npm i -g @nhrbuilds/kryptondb-cli
kryptondb run --port 27017 --no-socket
```

Or without a global install:

```bash
npx @nhrbuilds/kryptondb-cli run --port 27017 --no-socket
```

## What it installs

The package's postinstall step downloads
`kryptondb-<version>-<platform>-<arch>` from the
[KryptonDB releases](https://github.com/nhrbuilds/kryptondb/releases) that
matches this package's version, verifies the release's published SHA-256
checksum, and installs the binary, `LICENSE`, `NOTICE`, and
`THIRD-PARTY-LICENSES` into `~/.local/bin` (or
`%LOCALAPPDATA%\kryptondb\bin` on Windows).

An archive that fails verification is never extracted or installed. An
upgrade replaces the notices and the third-party licence directory rather than
merging into the previous release's files.

The `kryptondb` command runs the installed binary and installs it on first use
when the postinstall step did not run (`--ignore-scripts` or a restored cache).
With `KRYPTONDB_SKIP_DOWNLOAD` set it never downloads: it reports the missing
binary and the directories it searched instead.

## Options

```
kryptondb [server arguments...]         # forwarded to the binary

node install.mjs [--version <tag>] [--dir <path>] [--help]
```

- `--version <tag>` — install a specific release; defaults to this package's
  version, and `latest` follows the newest release.
- `--dir <path>` — install directory; `INSTALL_BIN` does the same through the
  environment.
- `KRYPTONDB_SKIP_DOWNLOAD=1` — skip the download and leave an existing
  install alone (use this in offline CI).
- `KRYPTONDB_BIN=<path>` — run that binary instead of the installed one.
- `GITHUB_TOKEN` (or `GH_TOKEN`) — optional; used only for the `latest`
  release lookup, to avoid GitHub API rate limits.
- `kryptondb --wrapper-version` (or `--cli-version`) — print this package's
  version; any other argument, including `--version`, goes to the server
  binary.

Supported platforms: Linux and macOS on x64 and arm64, Windows on x64 and
arm64. The installer requires Node.js 20 or later.

Apache-2.0. Not affiliated with MongoDB, Inc.; see the
[repository](https://github.com/nhrbuilds/kryptondb-js) for the full notice.
