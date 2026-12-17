import assert from "node:assert/strict";
import net from "node:net";
import { after, test } from "node:test";

import type { Document } from "bson";

import { KryptonClient } from "../../src/client.js";
import { KryptonConnectionError, KryptonProtocolError } from "../../src/errors.js";
import { decodeMessage, encodeMessage } from "../../src/wire.js";

type Handler = (
  body: Document,
  requestId: number,
  socket: net.Socket,
) => Document | undefined | Promise<Document | undefined>;

interface StubServer {
  uri: string;
  seen: string[];
  hellos: Document[];
  connections: number;
  dropConnections(): void;
  close(): Promise<void>;
}

async function startStub(handler: Handler): Promise<StubServer> {
  const sockets = new Set<net.Socket>();
  const seen: string[] = [];
  const hellos: Document[] = [];
  let connections = 0;
  let replyId = 1000;

  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 4) {
        const length = buffered.readInt32LE(0);
        if (buffered.length < length) return;
        const frame = buffered.subarray(0, length);
        buffered = buffered.subarray(length);
        const message = decodeMessage(frame);
        if (message.body.hello === 1) hellos.push(message.body);
        seen.push(String(message.body.hello === 1 ? "$hello" : Object.keys(message.body)[0]));
        void Promise.resolve(handler(message.body, message.requestId, socket)).then((reply) => {
          if (reply === undefined || socket.destroyed) return;
          replyId += 1;
          socket.write(encodeMessage(reply, replyId, message.requestId));
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    uri: `mongodb://127.0.0.1:${address.port}/app?connectTimeoutMS=2000&socketTimeoutMS=2000`,
    seen,
    hellos,
    get connections() {
      return connections;
    },
    dropConnections() {
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  } as StubServer;
}

const servers: StubServer[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

function stub(handler: Handler): Promise<StubServer> {
  return startStub(handler).then((server) => {
    servers.push(server);
    return server;
  });
}

const hello: Handler = (body) => {
  if (body.hello === 1) return { ok: 1, isWritablePrimary: true, maxWireVersion: 29 };
  return undefined;
};

async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

test("a client handshakes, then queues commands one at a time", async () => {
  const server = await stub(async (body) => {
    const base = hello(body, 0, null as unknown as net.Socket);
    if (base !== undefined) return base;
    return { ok: 1, tag: body.tag ?? 0, $db: body.$db };
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    const [first, second, third] = await Promise.all([
      client.command("app", { ping: 1, tag: "a" }),
      client.command("app", { ping: 1, tag: "b" }),
      client.command("app", { ping: 1, tag: "c" }),
    ]);
    assert.equal(first.tag, "a");
    assert.equal(second.tag, "b");
    assert.equal(third.tag, "c");
    assert.equal(third.$db, "app");
    assert.deepEqual(server.seen, ["$hello", "ping", "ping", "ping"]);
    assert.equal(server.connections, 1);
  } finally {
    await client.close();
  }
});

test("a reply that answers a different request is a protocol error, not a hang", async () => {
  const server = await startStub(async (body, requestId, socket) => {
    if (body.hello === 1) {
      socket.write(encodeMessage({ ok: 1 }, 9001, requestId));
      return undefined;
    }
    // Answer the wrong request id, as a confused or hostile peer would.
    socket.write(encodeMessage({ ok: 1, stray: true }, 9002, 999_999));
    return undefined;
  });
  servers.push(server);
  const client = await KryptonClient.connect(server.uri);
  try {
    await assert.rejects(client.command("app", { ping: 1 }), (error: unknown) => {
      assert.ok(error instanceof KryptonProtocolError);
      assert.match(error.message, /answered request 999999 while \d+ was waiting/);
      return true;
    });
  } finally {
    await client.close();
  }
});

test("a server error reply becomes a KryptonError with code and codeName", async () => {
  const server = await stub((body) => {
    if (body.hello === 1) return { ok: 1 };
    return { ok: 0, errmsg: "no such command", code: 59, codeName: "CommandNotFound" };
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    await assert.rejects(client.command("app", { nonsense: 1 }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /no such command/);
      assert.equal((error as { code?: number }).code, 59);
      assert.equal((error as { codeName?: string }).codeName, "CommandNotFound");
      return true;
    });
  } finally {
    await client.close();
  }
});

test("a silent server times out the request and the next command reconnects", async () => {
  let mute = true;
  const server = await stub(async (body) => {
    if (body.hello === 1) return { ok: 1 };
    if (mute) {
      mute = false;
      return undefined;
    }
    return { ok: 1, recovered: true };
  });
  const uri = server.uri.replace("socketTimeoutMS=2000", "socketTimeoutMS=100");
  const client = await KryptonClient.connect(uri);
  try {
    await assert.rejects(client.command("app", { ping: 1 }), KryptonConnectionError);
    const reply = await client.command("app", { ping: 1 });
    assert.equal(reply.recovered, true);
    assert.equal(server.connections, 2);
  } finally {
    await client.close();
  }
});

test("an AbortSignal cancels a pending command", async () => {
  const server = await stub(async (body) => {
    if (body.hello === 1) return { ok: 1 };
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { ok: 1 };
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    const controller = new AbortController();
    const pending = client.command("app", { ping: 1 }, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await assert.rejects(pending, (error: unknown) => {
      assert.equal((error as Error).name, "AbortError");
      return true;
    });
  } finally {
    await client.close();
  }
});

test("an abort that lands during a reconnect is not lost", async () => {
  let holdHello = false;
  let killNextCommand = true;
  let releaseHello!: () => void;
  const helloGate = new Promise<void>((resolve) => {
    releaseHello = resolve;
  });
  let helloSeen!: () => void;
  const sawHello = new Promise<void>((resolve) => {
    helloSeen = resolve;
  });
  const server = await stub(async (body, _requestId, socket) => {
    if (body.hello === 1) {
      if (!holdHello) return { ok: 1 };
      helloSeen();
      await helloGate;
      return { ok: 1 };
    }
    if (killNextCommand) {
      killNextCommand = false;
      socket.destroy();
      return undefined;
    }
    return { ok: 1 };
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    // Drop the connection and wait until the client has seen it, so the next
    // command is the one that reconnects.
    await assert.rejects(client.command("app", { ping: 1 }), KryptonConnectionError);
    holdHello = true;
    const controller = new AbortController();
    const pending = client.command("app", { ping: 1 }, { signal: controller.signal });
    await sawHello;
    controller.abort();
    // The handshake is still in flight and the SDK checks the signal once it
    // completes, so release the held hello and require AbortError: the abort
    // is honoured, not lost, and the command never resolves. (The SDK does not
    // currently race the signal against the handshake, so there is no
    // deterministic way to assert that it rejects before the reply.)
    releaseHello();
    await assert.rejects(pending, (error: unknown) => {
      assert.equal((error as Error).name, "AbortError");
      return true;
    });
  } finally {
    holdHello = false;
    releaseHello();
    await client.close();
  }
});

test("a frame header past the wire cap is refused before it is buffered", async () => {
  let sendBadFrame = false;
  const server = await stub((body, requestId, socket) => {
    if (body.hello === 1) return { ok: 1 };
    sendBadFrame = true;
    const header = Buffer.alloc(16);
    header.writeInt32LE(943_718_400, 0);
    header.writeInt32LE(1, 4);
    header.writeInt32LE(requestId, 8);
    header.writeInt32LE(2013, 12);
    socket.write(header);
    socket.write(Buffer.alloc(2 * 1024 * 1024, 0x2a));
    return undefined;
  });
  const client = await KryptonClient.connect(server.uri.replace("socketTimeoutMS=2000", "socketTimeoutMS=0"));
  try {
    const before = process.memoryUsage().rss;
    const started = Date.now();
    await assert.rejects(client.command("app", { ping: 1 }), (error: unknown) => {
      assert.ok(error instanceof KryptonProtocolError);
      assert.match(error.message, /943718400-byte frame/);
      assert.match(error.message, /wire cap/);
      return true;
    });
    const elapsed = Date.now() - started;
    const grew = process.memoryUsage().rss - before;
    assert.ok(sendBadFrame, "the stub should have sent the bad header");
    assert.ok(elapsed < 1_000, `rejected after ${elapsed} ms`);
    assert.ok(grew < 64 * 1024 * 1024, `rss grew by ${Math.round(grew / 1024)} KiB`);
  } finally {
    await client.close();
  }
});

test("a reply split across many small writes is reassembled", async () => {
  const server = await stub((body, requestId, socket) => {
    if (body.hello === 1) return { ok: 1 };
    const reply = encodeMessage({ ok: 1, fragmented: true }, 4242, requestId);
    let offset = 0;
    const pump = (): void => {
      if (offset >= reply.length || socket.destroyed) return;
      socket.write(reply.subarray(offset, offset + 3));
      offset += 3;
      setImmediate(pump);
    };
    pump();
    return undefined;
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    const reply = await client.command("app", { ping: 1 });
    assert.equal(reply.fragmented, true);
  } finally {
    await client.close();
  }
});

test("a stale frame delivered in the same write is dropped, and the connection keeps working", async () => {
  let call = 0;
  const server = await stub((body, requestId, socket) => {
    if (body.hello === 1) return { ok: 1 };
    call += 1;
    const reply = encodeMessage({ ok: 1, call }, 5000 + call, requestId);
    if (call === 1) {
      // Two frames in one write: the reply, then a frame answering a request
      // that no longer exists.
      socket.write(Buffer.concat([reply, encodeMessage({ ok: 1, stray: true }, 1, 999_999)]));
      return undefined;
    }
    return { ok: 1, call };
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    assert.equal((await client.command("app", { ping: 1 })).call, 1);
    assert.equal((await client.command("app", { ping: 1 })).call, 2);
  } finally {
    await client.close();
  }
});

test("a frame shorter than the header is refused", async () => {
  const server = await stub((body, requestId, socket) => {
    if (body.hello === 1) return { ok: 1 };
    const header = Buffer.alloc(16);
    header.writeInt32LE(8, 0);
    header.writeInt32LE(1, 4);
    header.writeInt32LE(requestId, 8);
    header.writeInt32LE(2013, 12);
    socket.write(header);
    return undefined;
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    await assert.rejects(client.command("app", { ping: 1 }), KryptonProtocolError);
  } finally {
    await client.close();
  }
});

test("a socket the server closed is replaced on the next command", async () => {
  let helloCount = 0;
  const server = await stub((body) => {
    if (body.hello === 1) helloCount += 1;
    return { ok: 1 };
  });
  const client = await KryptonClient.connect(server.uri);
  try {
    assert.equal(helloCount, 1);
    // The server drops the idle connection; the client must open a new one
    // rather than write into a dead socket.
    server.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reply = await client.command("app", { ping: 1 });
    assert.equal(reply.ok, 1);
    assert.equal(helloCount, 2);
  } finally {
    await client.close();
  }
});

test("a dead first host falls over to the live one in the same URI", async () => {
  const server = await stub((body) => {
    if (body.hello === 1) return { ok: 1 };
    return { ok: 1, via: "second" };
  });
  const dead = await closedPort();
  const client = await KryptonClient.connect(
    `mongodb://127.0.0.1:${dead},127.0.0.1:${server.uri.split(":")[2]?.split("/")[0]}/app?connectTimeoutMS=500`,
  );
  try {
    const reply = await client.command("app", { ping: 1 });
    assert.equal(reply.via, "second");
  } finally {
    await client.close();
  }
});

test("every host dead reports each failure", async () => {
  const first = await closedPort();
  const second = await closedPort();
  await assert.rejects(
    KryptonClient.connect(`mongodb://127.0.0.1:${first},127.0.0.1:${second}/app?connectTimeoutMS=300`),
    (error: unknown) => {
      assert.ok(error instanceof KryptonConnectionError);
      assert.match(error.message, /could not connect to any endpoint/);
      assert.match(error.message, new RegExp(String(first)));
      assert.match(error.message, new RegExp(String(second)));
      return true;
    },
  );
});

test("the app name from the URI and the options reaches the handshake", async () => {
  const server = await stub((body) => (body.hello === 1 ? { ok: 1 } : { ok: 1 }));
  const fromUri = await KryptonClient.connect(`${server.uri}&appName=suite-a`);
  const fromOptions = await KryptonClient.connect(server.uri, { appName: "suite-b" });
  try {
    const names = server.hellos.map((body) => (body.client as Document).application);
    assert.deepEqual(names, [{ name: "suite-a" }, { name: "suite-b" }]);
    const driver = (server.hellos[0] as Document).client as Document;
    assert.equal((driver.driver as Document).name, "@nhrbuilds/kryptondb");
  } finally {
    await fromUri.close();
    await fromOptions.close();
  }
});

test("connecting to a port nobody listens on fails with a connection error", async () => {
  const port = await closedPort();
  await assert.rejects(
    KryptonClient.connect(`mongodb://127.0.0.1:${port}/app?connectTimeoutMS=500`),
    KryptonConnectionError,
  );
});

test("closing twice is harmless and later commands are refused", async () => {
  const server = await stub((body) => (body.hello === 1 ? { ok: 1 } : { ok: 1 }));
  const client = await KryptonClient.connect(server.uri);
  await client.close();
  await client.close();
  await assert.rejects(client.command("app", { ping: 1 }), KryptonConnectionError);
});
