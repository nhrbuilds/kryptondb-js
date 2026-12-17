import net from "node:net";
import type { Document } from "bson";

import { KryptonConnectionError, KryptonError, KryptonProtocolError } from "./errors.js";
import { describeEndpoint, type Endpoint, type ParsedUri } from "./uri.js";
import { SDK_VERSION } from "./version.js";
import { HEADER_LENGTH, MAX_MESSAGE_LENGTH, decodeMessage, encodeMessage, type WireMessage } from "./wire.js";

export interface RequestOptions {
  /** Overrides `socketTimeoutMS` for this request. `0` disables the timeout. */
  timeoutMS?: number;
  signal?: AbortSignal;
}

export interface ConnectionOptions {
  /** Reported to the server in the handshake as `client.application.name`. */
  appName?: string;
}

interface PendingRequest {
  readonly requestId: number;
  readonly resolve: (message: WireMessage) => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
  detach: (() => void) | undefined;
}

/**
 * Incoming bytes, held as the chunks the socket delivered. A frame is copied
 * exactly once, when all of it has arrived, so a large reply costs one copy
 * rather than one per chunk.
 */
class FrameBuffer {
  private chunks: Buffer[] = [];
  private length = 0;

  get buffered(): number {
    return this.length;
  }

  append(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  /** The first `count` bytes, leaving them in place. */
  peek(count: number): Buffer | undefined {
    if (this.length < count) return undefined;
    const first = this.chunks[0];
    if (first !== undefined && first.length >= count) return first.subarray(0, count);
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, count - offset);
      chunk.copy(out, offset, 0, take);
      offset += take;
      if (offset === count) break;
    }
    return out;
  }

  /** The first `count` bytes, removing them. */
  take(count: number): Buffer {
    const first = this.chunks[0];
    if (first !== undefined && first.length === count) {
      this.chunks.shift();
      this.length -= count;
      return first;
    }
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const chunk = this.chunks[0];
      if (chunk === undefined) throw new Error("frame buffer underrun");
      const take = Math.min(chunk.length, count - offset);
      chunk.copy(out, offset, 0, take);
      offset += take;
      if (take === chunk.length) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(take);
    }
    this.length -= count;
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.length = 0;
  }
}

/**
 * One OP_MSG connection. It carries a single in-flight request at a time and
 * queues the rest, so a reply is always the one the pending request asked
 * for; a socket that died is replaced on the next command.
 */
export class Connection {
  private readonly uri: ParsedUri;
  private readonly appName: string | undefined;
  private socket: net.Socket | undefined;
  private readonly buffer = new FrameBuffer();
  private pending: PendingRequest | undefined;
  private nextRequestId = 1;
  private tail: Promise<unknown> = Promise.resolve();
  private connecting: Promise<void> | undefined;
  private closed = false;
  private endpointIndex = 0;
  private hello: Document | undefined;

  constructor(uri: ParsedUri, options: ConnectionOptions = {}) {
    this.uri = uri;
    this.appName = options.appName;
  }

  /** The reply to the `hello` handshake, once connected. */
  get serverInfo(): Document | undefined {
    return this.hello;
  }

  get isOpen(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  async open(): Promise<void> {
    await this.ensureConnected();
  }

  /** Run one command against `db`, waiting for its queued turn. */
  async command(db: string, command: Document, options: RequestOptions = {}): Promise<Document> {
    if (this.closed) {
      throw new KryptonConnectionError("connection is closed");
    }
    return this.enqueue(async () => {
      const body: Document = { ...command };
      if (body.$db === undefined) body.$db = db;
      const reply = await this.exchange(body, options);
      return reply.body;
    });
  }

  /** Close the socket; in-flight work fails with a connection error. */
  async close(): Promise<void> {
    this.closed = true;
    const socket = this.socket;
    this.socket = undefined;
    this.failPending(new KryptonConnectionError("connection is closed"));
    if (socket !== undefined) {
      await new Promise<void>((resolve) => {
        socket.end(() => resolve());
        // A peer that does not answer the FIN must not keep `close` waiting.
        const timer = setTimeout(() => {
          socket.destroy();
          resolve();
        }, 1_000);
        timer.unref();
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async exchange(body: Document, options: RequestOptions): Promise<WireMessage> {
    const signal = options.signal;
    signal?.throwIfAborted();
    await this.ensureConnected();
    // The abort may have landed while the socket or handshake was in flight;
    // an AbortSignal does not replay, so it is checked again here.
    signal?.throwIfAborted();

    const socket = this.socket;
    if (socket === undefined) throw new KryptonConnectionError("connection is not open");

    const timeoutMS = options.timeoutMS ?? this.uri.socketTimeoutMS;
    const requestId = this.allocateRequestId();
    const frame = encodeMessage(body, requestId);

    const reply = await new Promise<WireMessage>((resolve, reject) => {
      const pending: PendingRequest = {
        requestId,
        resolve,
        reject,
        timer: undefined,
        detach: undefined,
      };
      this.pending = pending;

      if (timeoutMS > 0) {
        pending.timer = setTimeout(() => {
          // The reply may still be on its way; a socket whose reply we gave
          // up on cannot be reused without mixing up the next request.
          this.failPending(
            new KryptonConnectionError(
              `request ${requestId} timed out after ${timeoutMS} ms`,
            ),
          );
          this.destroySocket();
        }, timeoutMS);
      }
      if (signal !== undefined) {
        const onAbort = (): void => {
          this.failPending(abortError());
          this.destroySocket();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pending.detach = () => signal.removeEventListener("abort", onAbort);
      }

      socket.write(frame, (error) => {
        if (error && this.pending === pending) {
          this.failPending(
            new KryptonConnectionError(`write failed: ${error.message}`, { cause: error }),
          );
          this.destroySocket();
        }
      });
    });

    if (reply.body.ok === undefined && reply.body.errmsg === undefined) {
      throw new KryptonProtocolError("reply has no ok field");
    }
    return reply;
  }

  private allocateRequestId(): number {
    const id = this.nextRequestId;
    this.nextRequestId = id >= 2_147_483_646 ? 1 : id + 1;
    return id;
  }

  private ensureConnected(): Promise<void> {
    if (this.socket !== undefined && !this.socket.destroyed) return Promise.resolve();
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connect(): Promise<void> {
    if (this.closed) throw new KryptonConnectionError("connection is closed");
    const socket = await this.openSocket();
    this.socket = socket;
    this.buffer.clear();
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (error: Error) => {
      if (this.socket !== socket) return;
      this.failPending(new KryptonConnectionError(`socket error: ${error.message}`, { cause: error }));
      this.destroySocket();
    });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.failPending(new KryptonConnectionError("the server closed the connection"));
    });

    const requestId = this.allocateRequestId();
    const helloReply = await this.writeAndWait(socket, this.helloBody(), requestId);
    if (helloReply.body.ok !== 1 && helloReply.body.ok !== true) {
      this.destroySocket();
      const errmsg = typeof helloReply.body.errmsg === "string" ? helloReply.body.errmsg : "handshake failed";
      throw new KryptonError(`hello failed: ${errmsg}`, { reply: helloReply.body });
    }
    this.hello = helloReply.body;
  }

  private helloBody(): Document {
    const client: Document = {
      driver: { name: "@nhrbuilds/kryptondb", version: SDK_VERSION },
      os: { type: process.platform, architecture: process.arch },
      platform: `Node.js ${process.versions.node}`,
    };
    if (this.appName !== undefined) client.application = { name: this.appName };
    return { hello: 1, $db: "admin", client };
  }

  private writeAndWait(socket: net.Socket, body: Document, requestId: number): Promise<WireMessage> {
    const timeoutMS = this.uri.connectTimeoutMS;
    return new Promise<WireMessage>((resolve, reject) => {
      const pending: PendingRequest = { requestId, resolve, reject, timer: undefined, detach: undefined };
      this.pending = pending;
      if (timeoutMS > 0) {
        pending.timer = setTimeout(() => {
          this.failPending(
            new KryptonConnectionError(`hello reply did not arrive within ${timeoutMS} ms`),
          );
          this.destroySocket();
        }, timeoutMS);
      }
      socket.write(encodeMessage(body, requestId), (error) => {
        if (error && this.pending === pending) {
          this.failPending(new KryptonConnectionError(`write failed: ${error.message}`, { cause: error }));
          this.destroySocket();
        }
      });
    });
  }

  /**
   * Connect to the first endpoint that answers, starting with the one that
   * worked last time. A URI may list several hosts (`mongodb://a:1,b:2/`), and
   * one dead host must not fail a request while another is alive.
   */
  private async openSocket(): Promise<net.Socket> {
    const endpoints = this.uri.endpoints;
    const failures: string[] = [];
    for (let attempt = 0; attempt < endpoints.length; attempt += 1) {
      const index = (this.endpointIndex + attempt) % endpoints.length;
      const endpoint = endpoints[index] as Endpoint;
      try {
        const socket = await this.connectTo(endpoint);
        this.endpointIndex = index;
        return socket;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    throw new KryptonConnectionError(
      endpoints.length === 1
        ? (failures[0] ?? "could not connect")
        : `could not connect to any endpoint: ${failures.join("; ")}`,
    );
  }

  private connectTo(endpoint: Endpoint): Promise<net.Socket> {
    const label = describeEndpoint(endpoint);
    return new Promise<net.Socket>((resolve, reject) => {
      const socket =
        endpoint.kind === "tcp"
          ? net.createConnection({
              host: endpoint.host,
              port: endpoint.port,
              autoSelectFamily: true,
            })
          : net.createConnection({ path: endpoint.path });
      const timeoutMS = this.uri.connectTimeoutMS;
      let settled = false;
      const timer =
        timeoutMS > 0
          ? setTimeout(() => {
              settle(undefined, new KryptonConnectionError(`could not connect to ${label} within ${timeoutMS} ms`));
            }, timeoutMS)
          : undefined;

      const settle = (value: net.Socket | undefined, error?: Error): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
        if (value !== undefined) {
          socket.setNoDelay(true);
          resolve(value);
          return;
        }
        socket.destroy();
        reject(error ?? new KryptonConnectionError(`could not connect to ${label}`));
      };
      const onConnect = (): void => settle(socket);
      const onError = (error: Error): void =>
        settle(undefined, new KryptonConnectionError(`could not connect to ${label}: ${error.message}`, { cause: error }));
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer.append(chunk);
    for (;;) {
      const header = this.buffer.peek(4);
      if (header === undefined) return;
      const messageLength = header.readInt32LE(0);
      // A declared length is checked against the cap before a single byte of
      // the body is buffered: a peer cannot make the client hold more than
      // one frame's worth of memory by announcing an enormous frame.
      if (messageLength < HEADER_LENGTH || messageLength > MAX_MESSAGE_LENGTH) {
        this.failPending(
          new KryptonProtocolError(
            `the server declared a ${messageLength}-byte frame; the wire cap is ${MAX_MESSAGE_LENGTH} bytes`,
          ),
        );
        this.destroySocket();
        return;
      }
      if (this.buffer.buffered < messageLength) return;
      const frame = this.buffer.take(messageLength);
      let message: WireMessage;
      try {
        message = decodeMessage(frame);
      } catch (error) {
        this.failPending(error instanceof Error ? error : new KryptonProtocolError(String(error)));
        this.destroySocket();
        return;
      }
      const pending = this.pending;
      if (pending === undefined) {
        // A reply to a request this connection already abandoned: drop it.
        continue;
      }
      if (pending.requestId !== message.responseTo) {
        this.failPending(
          new KryptonProtocolError(
            `the server answered request ${message.responseTo} while ${pending.requestId} was waiting`,
          ),
        );
        this.destroySocket();
        return;
      }
      this.settlePending();
      pending.resolve(message);
    }
  }

  private failPending(error: Error): void {
    const pending = this.pending;
    if (pending === undefined) return;
    this.settlePending();
    pending.reject(error);
  }

  private settlePending(): void {
    const pending = this.pending;
    this.pending = undefined;
    if (pending?.timer !== undefined) clearTimeout(pending.timer);
    pending?.detach?.();
  }

  private destroySocket(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.buffer.clear();
    if (socket !== undefined) socket.destroy();
  }
}

function abortError(): Error {
  const error = new Error("the operation was aborted");
  error.name = "AbortError";
  return error;
}
