// The installer's error type. Every failure the installer expects to explain
// to a person is an InstallError, so the entry point has one branch to handle.

export class InstallError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "InstallError";
  }
}

/** An archive that cannot be read, decompressed, or safely written out. */
export class ExtractionError extends InstallError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "ExtractionError";
  }
}
