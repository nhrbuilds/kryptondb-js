# Security policy

These packages are a Node.js client for KryptonDB (the SDK) and an installer
for the KryptonDB server binary (the CLI). The SDK opens a TCP or local-socket
connection to a KryptonDB server; it ships no server code and stores no data.
KryptonDB itself is a disposable document store for tests and agents: it has
no authentication and no TLS, so run it on loopback only.

## Supported versions

| Package | Version | Supported |
| --- | --- | --- |
| `@nhrbuilds/kryptondb` | 1.2.x | Yes |
| `@nhrbuilds/kryptondb-cli` | 1.2.x | Yes |

Only the latest minor line receives fixes. There is no long-term-support
branch.

## Reporting a vulnerability

Email **nowshad@nhrdev.com** with the subject prefix `kryptondb-js security`.
Include:

- the package and version (`npm ls @nhrbuilds/kryptondb`),
- the Node.js version and platform,
- a minimal reproduction (a script, a URI, or a BSON frame).

Please do not open a public issue before a fix is available. Best-effort
acknowledgement is within 3 business days; a fix or mitigation plan follows
as soon as the report is reproduced. Reporters are credited in the release
notes unless they ask otherwise.

## In scope

- Wire framing in the SDK: header parsing, message-length handling, BSON
  decode of untrusted replies, cursor bookkeeping.
- URI handling: percent-encoded socket paths, host parsing, query options.
- Installer integrity: checksum verification, archive extraction, and the
  installed file layout (an archive must never be able to write outside the
  install directory). A `.zip` is parsed in-process and every entry path is
  checked against the destination; a `.tar.gz` is extracted with the platform
  `tar`, whose refusal of absolute paths, `..` components, and writes through
  symlinks is the guarantee there. Only a download whose SHA-256 matches the
  release's published digest is ever handed to either extractor.

## Out of scope

- The KryptonDB server binary. Report those to the
  [kryptondb repository](https://github.com/nhrbuilds/kryptondb) security
  process.
- Denial of service through a server the caller chose to connect to
  (a member of the same trust domain as the caller).
