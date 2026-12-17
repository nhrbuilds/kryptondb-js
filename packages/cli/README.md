<div align="center">

<h1><img src="https://raw.githubusercontent.com/nhrbuilds/kryptondb-js/main/assets/banner.png" alt="KryptonDB: local, disposable document databases for MongoDB workflows" width="100%" /></h1>

![CI](https://github.com/nhrbuilds/kryptondb-js/actions/workflows/ci.yml/badge.svg)
![npm @nhrbuilds/kryptondb-cli](https://img.shields.io/npm/v/@nhrbuilds/kryptondb-cli)
![License Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

</div>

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

The package's postinstall step downloads the release archive that matches this
package's version - for example `kryptondb-1.2.0-linux-x86_64.tar.gz`, in the
form `kryptondb-<version>-<os>-<arch>` with `os` one of `linux`, `darwin`, or
`windows`, `arch` one of `x86_64` or `aarch64`, and a `.zip` on Windows - from
the [KryptonDB releases](https://github.com/nhrbuilds/kryptondb/releases),
verifies the release's published SHA-256 checksum, and installs the binary,
`LICENSE`, `NOTICE`, and `THIRD-PARTY-LICENSES` into `~/.local/bin` (or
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

## Binary search order

The `kryptondb` command checks these directories in order and runs the first
`kryptondb` (`kryptondb.exe` on Windows) it finds:

1. `$INSTALL_BIN`, when set
2. `~/.local/bin` on Linux and macOS, `%LOCALAPPDATA%\kryptondb\bin` on Windows
3. `~/.kryptondb/bin`
4. `%LOCALAPPDATA%\kryptondb` on Windows

Duplicate directories are dropped.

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

`KRYPTONDB_SKIP_DOWNLOAD=1` keeps the postinstall step from downloading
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

Apache-2.0. Not affiliated with MongoDB, Inc.; see
[LICENSE](https://github.com/nhrbuilds/kryptondb-js/blob/main/LICENSE),
[NOTICE](https://github.com/nhrbuilds/kryptondb-js/blob/main/NOTICE),
[CHANGELOG.md](https://github.com/nhrbuilds/kryptondb-js/blob/main/CHANGELOG.md),
and [docs/publishing.md](https://github.com/nhrbuilds/kryptondb-js/blob/main/docs/publishing.md)
for releasing the package.
