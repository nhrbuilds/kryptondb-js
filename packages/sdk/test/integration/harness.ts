import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** A running KryptonDB server the integration tests can use. */
export interface TestServer {
  readonly uri: string;
  readonly port: number;
  readonly binary: string;
  /** The Unix socket the server bound, when one was asked for. */
  readonly socketPath?: string;
  stop(): Promise<void>;
}

export interface StartOptions {
  /** Bind a Unix socket (POSIX only) instead of TCP only. */
  socket?: boolean;
}

const CANDIDATES = [
  path.join(os.homedir(), ".local", "bin", "kryptondb"),
  path.join(os.homedir(), ".kryptondb", "bin", "kryptondb"),
  "/usr/local/bin/kryptondb",
];

/**
 * The KryptonDB binary the integration tests run. Set `KRYPTONDB_BIN` to
 * point at a release binary; otherwise the usual install locations are
 * searched. When there is none, the integration tests are skipped.
 */
export function findServerBinary(): string | undefined {
  const fromEnv = process.env.KRYPTONDB_BIN;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return existsSync(fromEnv) ? fromEnv : undefined;
  }
  return CANDIDATES.find((candidate) => existsSync(candidate));
}

/** Why the integration suite cannot run, phrased for a failing test. */
export function missingBinaryMessage(): string {
  const fromEnv = process.env.KRYPTONDB_BIN;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return `KRYPTONDB_BIN points at ${fromEnv}, which is not an executable file`;
  }
  return `no KryptonDB binary found; set KRYPTONDB_BIN or install one (looked in ${CANDIDATES.join(", ")})`;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("could not allocate a port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, deadline: number): Promise<void> {
  for (;;) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return;
    if (Date.now() > deadline) throw new Error(`server did not listen on port ${port} in time`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Start `kryptondb run` on a free port in its own temporary directory. */
export async function startServer(options: StartOptions = {}): Promise<TestServer> {
  const binary = findServerBinary();
  if (binary === undefined) {
    throw new Error("no KryptonDB binary; set KRYPTONDB_BIN");
  }
  const port = await freePort();
  const directory = await mkdtemp(path.join(os.tmpdir(), "kryptondb-js-"));
  // Keep the socket name short: a temporary directory plus a long name can
  // exceed the platform's limit on a socket path.
  const socketPath = path.join(directory, "k.sock");
  const args = ["run", "--port", String(port), "--log-format", "text"];
  if (options.socket === true) args.push("--socket", socketPath);
  else args.push("--no-socket");
  const child: ChildProcess = spawn(binary, args, {
    cwd: directory,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));

  try {
    await waitForPort(port, Date.now() + 20_000);
  } catch (error) {
    child.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
    throw new Error(
      `KryptonDB did not start: ${error instanceof Error ? error.message : String(error)}\n${output}`,
    );
  }

  return {
    uri: `mongodb://127.0.0.1:${port}/app`,
    port,
    binary,
    ...(options.socket === true ? { socketPath } : {}),
    async stop() {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** A database name no other test in this process uses. */
export function uniqueDatabase(prefix = "app"): string {
  return `${prefix}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
}
