# Publishing the KryptonDB Node.js packages

The two packages are published by hand. There is no npm token in CI: the
workflow only proves that both packages build, pack, and pass
`npm publish --dry-run`, so a release is a deliberate step a person takes.

## What a release is

A release is one version, published to npm in this order, matching a
`nhrbuilds/kryptondb` release tag:

1. `@nhrbuilds/kryptondb-cli` — the installer, which downloads the server
   release matching its own version.
2. `@nhrbuilds/kryptondb` — the SDK.

Both packages carry the server's version (`1.2.0` for tag `v1.2.0`). The
installer resolves assets from the tag of its own version, so publishing a
package version without the matching server release leaves users with a
download that 404s. `npm run version:check` enforces that:

- it fails when the two packages disagree with each other;
- it fails when the SDK's handshake version (`packages/sdk/src/version.ts`)
  disagrees with its manifest;
- it fails when `nhrbuilds/kryptondb` has no release tag for the package
  version;
- it warns, and still succeeds, when the newest release is merely newer than
  the packages, so CI stays green between a server release and the npm bump;
- it fails closed when the GitHub API cannot be consulted at all (a rate
  limit or an outage): it retries with backoff and then fails, because "the
  tag could not be checked" is not "the tag is fine". Set `GITHUB_TOKEN` to
  raise the rate limit; the `version (release-tag guard)` CI job passes one.

## Before publishing

```bash
git clone https://github.com/nhrbuilds/kryptondb-js.git
cd kryptondb-js
npm ci
npm run typecheck
npm test
KRYPTONDB_BIN=/path/to/kryptondb npm run test:integration
npm run version:check          # exits 0 only when the versions match
```

Then check the tarballs themselves, not just the build:

```bash
npm run pack                   # writes one .tgz per package at the repo root
tar -tzf nhrbuilds-kryptondb-1.2.0.tgz | grep -E "LICENSE|NOTICE|dist/index"
tar -tzf nhrbuilds-kryptondb-cli-1.2.0.tgz | grep -E "LICENSE|NOTICE|install.mjs|lib/|scripts/"
```

The SDK tarball carries `dist/`, `LICENSE`, and `NOTICE` (plus its manifest
and README); the CLI tarball carries `install.mjs`, `lib/`, `scripts/`,
`LICENSE`, and `NOTICE`. `node scripts/check-tarballs.mjs` asserts exactly
that (and that no test or `.tmp-test` output slipped in), which is what the
`pack` CI job runs. Apache-2.0 requires the licence to travel with the
package, and npm only packs a `LICENSE` that sits in the package directory, so
`packages/*/LICENSE` and `packages/*/NOTICE` are copies of the root files and
`npm test` fails when they drift.

## Bumping the version

The versions are set in three places and must agree:

- `packages/sdk/package.json`
- `packages/cli/package.json`
- `CHANGELOG.md` (a new `## <version>` section)

Also update the version the SDK reports in its handshake metadata
(`packages/sdk/src/version.ts`). `npm run version:check` and a unit test both
compare it with the manifest, so a stale value fails CI.

Commit the bump, push `main`, and confirm `npm run version:check` is green
against the new server tag.

## Publish

Run everything from the repository root, after `npm ci`: the release scripts
publish both workspaces through the root toolchain, and the SDK's `prepack`
needs `typescript` and `@types/node` from the root `node_modules` to build the
`dist/` that is not committed — without the install, the publish fails while
compiling.

```bash
npm ci                          # once per checkout; the release scripts need it
npm login                       # an account with write access to @nhrbuilds
npm config get registry         # https://registry.npmjs.org/

npm run release:dry             # packs and dry-runs both, publishes nothing
npm run release                 # publishes the CLI, then the SDK
```

`release:dry` is exactly `release` with `--dry-run` on both publishes, so the
whole path can be rehearsed. `release` runs `release:cli` and then
`release:sdk` and stops on the first failure, so a failed CLI publish never
leaves a half-released pair.

The CLI goes first: a user who upgrades the SDK and then the CLI would
otherwise run a new SDK against the previous server, which is supported but
not what the release notes describe.

To publish a single package alone, run npm inside it, each from the
repository root:

```bash
cd packages/cli && npm publish --access public
cd packages/sdk && npm publish --access public
```

`--access public` is required because both packages are scoped.

## Verify

```bash
npm view @nhrbuilds/kryptondb-cli version
npm view @nhrbuilds/kryptondb version

npx @nhrbuilds/kryptondb-cli --version
```

In a fresh directory, install both and run one round trip:

```bash
npm i @nhrbuilds/kryptondb @nhrbuilds/kryptondb-cli
npx kryptondb run --port 27017 --no-socket &

# Wait for the server to accept connections before the round trip: a cold CI
# runner has no other synchronisation point.
for _ in $(seq 1 100); do
  nc -z 127.0.0.1 27017 2>/dev/null && break
  sleep 0.1
done

node --input-type=module -e '
  import { KryptonClient } from "@nhrbuilds/kryptondb";
  const client = await KryptonClient.connect("mongodb://127.0.0.1:27017/app");
  await client.db("app").collection("items").insertOne({ _id: 1 });
  console.log(await client.db("app").collection("items").countDocuments());
  await client.close();
'
```

The SDK is ESM-only, so the snippet imports it rather than calling
`require()`, which works only on Node.js versions where `require(esm)` exists.

## If a publish is wrong

`npm unpublish` is only usable within 72 hours and breaks anyone who installed
the version. Prefer deprecating it, then publishing a patch:

```bash
npm deprecate @nhrbuilds/kryptondb@1.2.0 "broken install; use 1.2.1"
```

A version that was never published can be reused; a version that was published
cannot, so bump rather than republish.

## Continuous integration

`.github/workflows/ci.yml` runs, on every push to `main` and every pull
request:

- `test` — `npm ci`, `npm run typecheck`, `npm test`, on Ubuntu, macOS, and
  Windows across Node 20 (pinned to the 20.19 line, the first with
  `require(esm)`), 22, and 24.
- `version` — the release-tag guard alone, on Ubuntu with a `GITHUB_TOKEN`, so
  it makes one authenticated call instead of nine unauthenticated ones and
  fails closed if the API is unavailable.
- `integration` — downloads the newest release binary with the CLI package's
  own installer and runs the SDK integration tests against it (Ubuntu).
- `pack` — `npm pack`, an assertion that both tarballs carry `LICENSE` and
  `NOTICE`, and `npm publish --dry-run --access public` for both packages on
  all three operating systems.

No job publishes.
