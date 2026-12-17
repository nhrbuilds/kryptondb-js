// Which release asset a platform installs, and what it is called. Pure
// functions so the mapping can be tested without touching a network.

/** The platforms the KryptonDB release publishes a binary for. */
export const SUPPORTED = Object.freeze({
  linux: Object.freeze(["x64", "arm64"]),
  darwin: Object.freeze(["x64", "arm64"]),
  win32: Object.freeze(["x64", "arm64"]),
});

export class UnsupportedPlatformError extends Error {
  constructor(platform, arch) {
    super(
      `KryptonDB has no release binary for ${platform}/${arch}; supported: linux and darwin on x64/arm64, windows on x64/arm64`,
    );
    this.name = "UnsupportedPlatformError";
    this.platform = platform;
    this.arch = arch;
  }
}

/** The architecture spelling the release assets use. */
export function releaseArch(arch) {
  if (arch === "x64" || arch === "x86_64") return "x86_64";
  if (arch === "arm64" || arch === "aarch64") return "aarch64";
  return undefined;
}

/** `{ os, arch, target, extension }` for a supported platform, else throws. */
export function resolveTarget(platform = process.platform, arch = process.arch) {
  const supported = SUPPORTED[platform];
  const releaseArchitecture = releaseArch(arch);
  if (supported === undefined || releaseArchitecture === undefined || !supported.includes(arch)) {
    throw new UnsupportedPlatformError(platform, arch);
  }
  const os = platform === "win32" ? "windows" : platform;
  return {
    os,
    arch: releaseArchitecture,
    target: `${os}-${releaseArchitecture}`,
    extension: platform === "win32" ? "zip" : "tar.gz",
  };
}

/** `kryptondb-1.2.0-linux-x86_64.tar.gz`, the name the release publishes. */
export function archiveName(version, target) {
  return `kryptondb-${stripV(version)}-${target.target}.${target.extension}`;
}

export function stripV(version) {
  return version.startsWith("v") ? version.slice(1) : version;
}

/** The published release URL of one asset. */
export function releaseUrl(repository, version, asset) {
  return `https://github.com/${repository}/releases/download/${version}/${asset}`;
}
