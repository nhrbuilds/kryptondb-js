# Contributing to KryptonDB for Node.js

## Prerequisites

- Node.js 20.19 or later for the SDK (20 or later for the CLI installer); CI
  also runs 22 and 24.
- npm, since the repository is an npm workspaces monorepo.
- Optional: a KryptonDB binary for the integration tests.

## Setup and checks

```bash
npm ci
npm run typecheck
npm test                      # unit tests, no server needed
npm run pack                  # both tarballs
node scripts/check-tarballs.mjs
```

The integration tests start a real server on a free port and need a binary:

```bash
node packages/cli/install.mjs --dir ~/.local/bin
KRYPTONDB_BIN=~/.local/bin/kryptondb npm run test:integration
```

## Publishing

The two packages are published by hand. [docs/publishing.md](docs/publishing.md)
covers the version guard, the tarball checks, and the release order.

## Clean-room rule

This project implements document-database behaviour from public wire and BSON
specifications and black-box tests, without reading MongoDB source or official
MongoDB documentation. Contributions must keep that clean room:

- Do not copy, port, or paraphrase MongoDB source code or documentation.
- Write original code, comments, and prose.
- Add only permissively licensed dependencies (no SSPL, AGPL, GPL, LGPL, or
  non-commercial licences). The SDK's one runtime dependency is `bson`
  (Apache-2.0).
- Keep vendor mentions nominative and non-affiliating.

## Licence

Contributions are made under the project's licence, Apache-2.0; see
[LICENSE](LICENSE) and [NOTICE](NOTICE).
