/**
 * The version this package reports to the server in its handshake metadata
 * (`client.driver.version`).
 *
 * It is a committed constant because the handshake body is encoded before any
 * package manifest is read at runtime. Two checks keep it honest: a unit test
 * compares it with `packages/sdk/package.json`, and `npm run version:check`
 * refuses a release where they disagree.
 */
export const SDK_VERSION = "1.2.0";
