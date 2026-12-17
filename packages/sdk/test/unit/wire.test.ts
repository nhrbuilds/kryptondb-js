import assert from "node:assert/strict";
import { test } from "node:test";

import { KryptonProtocolError } from "../../src/errors.js";
import { OP_MSG, decodeMessage, encodeMessage } from "../../src/wire.js";

/**
 * The bytes a client must put on the wire for `{ping: 1, $db: "admin"}` with
 * request id 42, written out by hand from the protocol framing rules:
 * a 16-byte little-endian header (length, requestID, responseTo, opCode), the
 * flag word, a kind-0 section, and one BSON document.
 */
const GOLDEN_COMMAND = Buffer.from([
  // messageLength = 51
  0x33, 0x00, 0x00, 0x00,
  // requestID = 42
  0x2a, 0x00, 0x00, 0x00,
  // responseTo = 0
  0x00, 0x00, 0x00, 0x00,
  // opCode = 2013
  0xdd, 0x07, 0x00, 0x00,
  // flagBits: none
  0x00, 0x00, 0x00, 0x00,
  // section kind 0 (body)
  0x00,
  // BSON document, 30 bytes
  0x1e, 0x00, 0x00, 0x00,
  // int32 ping = 1
  0x10, 0x70, 0x69, 0x6e, 0x67, 0x00, 0x01, 0x00, 0x00, 0x00,
  // string $db = "admin"
  0x02, 0x24, 0x64, 0x62, 0x00, 0x06, 0x00, 0x00, 0x00, 0x61, 0x64, 0x6d, 0x69, 0x6e, 0x00,
  // document terminator
  0x00,
]);

/** A hand-built server reply, `{ok: 1.0, n: 3}`, answers request 42. */
const GOLDEN_REPLY = Buffer.from([
  // messageLength = 45
  0x2d, 0x00, 0x00, 0x00,
  // requestID = 7
  0x07, 0x00, 0x00, 0x00,
  // responseTo = 42
  0x2a, 0x00, 0x00, 0x00,
  // opCode = 2013
  0xdd, 0x07, 0x00, 0x00,
  // flagBits
  0x00, 0x00, 0x00, 0x00,
  // section kind 0
  0x00,
  // BSON document, 24 bytes
  0x18, 0x00, 0x00, 0x00,
  // double ok = 1.0
  0x01, 0x6f, 0x6b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x3f,
  // int32 n = 3
  0x10, 0x6e, 0x00, 0x03, 0x00, 0x00, 0x00,
  // terminator
  0x00,
]);

test("encodeMessage produces the golden command frame", () => {
  const encoded = encodeMessage({ ping: 1, $db: "admin" }, 42);
  assert.equal(encoded.length, GOLDEN_COMMAND.length);
  assert.equal(encoded.toString("hex"), GOLDEN_COMMAND.toString("hex"));
});

test("decodeMessage reads the golden reply frame", () => {
  const message = decodeMessage(GOLDEN_REPLY);
  assert.equal(message.requestId, 7);
  assert.equal(message.responseTo, 42);
  assert.equal(message.flags, 0);
  assert.equal(message.body.ok, 1);
  assert.equal(message.body.n, 3);
});

test("encode and decode round-trip rich BSON values", () => {
  const body = {
    insert: "items",
    documents: [
      { _id: 1, name: "ada", score: 1.5, flag: true, nothing: null, tags: ["a", "b"] },
    ],
    ordered: false,
    $db: "app",
  };
  const frame = encodeMessage(body, 9);
  const message = decodeMessage(frame);
  assert.equal(message.requestId, 9);
  assert.deepEqual(message.body, body);
});

test("a frame with the wrong opcode is refused", () => {
  const frame = Buffer.from(GOLDEN_REPLY);
  frame.writeInt32LE(1, 12); // OP_REPLY
  assert.throws(() => decodeMessage(frame), KryptonProtocolError);
});

test("a frame whose length field disagrees with the bytes read is refused", () => {
  const frame = Buffer.from(GOLDEN_REPLY);
  frame.writeInt32LE(99, 0);
  assert.throws(() => decodeMessage(frame), /does not match/);
  assert.throws(() => decodeMessage(Buffer.alloc(8)), /shorter than/);
});

test("a body whose BSON length overruns the frame is refused", () => {
  const frame = Buffer.from(GOLDEN_REPLY);
  frame.writeInt32LE(4096, 21);
  assert.throws(() => decodeMessage(frame), /invalid BSON body length/);
});

test("the opcode constant matches the protocol", () => {
  assert.equal(OP_MSG, 2013);
  assert.equal(GOLDEN_COMMAND.readInt32LE(12), OP_MSG);
});

/** Wrap a payload in the 16-byte header plus the flag word. */
function frame(payload: Buffer, options: { responseTo?: number; flags?: number } = {}): Buffer {
  const header = Buffer.alloc(16);
  header.writeInt32LE(16 + payload.length, 0);
  header.writeInt32LE(7, 4);
  header.writeInt32LE(options.responseTo ?? 0, 8);
  header.writeInt32LE(OP_MSG, 12);
  return Buffer.concat([header, payload]);
}

function section(kind: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([kind]), body]);
}

function flagsWord(flags: number): Buffer {
  const word = Buffer.alloc(4);
  word.writeUInt32LE(flags, 0);
  return word;
}

const BODY = GOLDEN_REPLY.subarray(21);

test("a reply with the checksum flag decodes, its trailing CRC ignored", () => {
  const message = frame(Buffer.concat([flagsWord(1), section(0, BODY), Buffer.alloc(4, 0xab)]));
  const decoded = decodeMessage(message);
  assert.equal(decoded.flags, 1);
  assert.equal(decoded.body.ok, 1);
  assert.equal(decoded.body.n, 3);
});

test("a kind-1 document sequence after the body is skipped, not mis-parsed", () => {
  const document = Buffer.from(BODY);
  const identifier = Buffer.concat([Buffer.from("documents"), Buffer.from([0])]);
  const sequenceLength = Buffer.alloc(4);
  sequenceLength.writeInt32LE(4 + identifier.length + document.length, 0);
  const message = frame(
    Buffer.concat([flagsWord(0), section(0, BODY), section(1, Buffer.concat([sequenceLength, identifier, document]))]),
  );
  const decoded = decodeMessage(message);
  assert.equal(decoded.body.n, 3);
});

test("an oversized command fails with the limit named, not a RangeError", () => {
  const huge = { insert: "items", documents: [{ _id: 1, payload: "x".repeat(18 * 1024 * 1024) }] };
  assert.throws(
    () => encodeMessage(huge, 1),
    (error: unknown) => {
      assert.ok(error instanceof KryptonProtocolError);
      assert.match(error.message, /16777216 bytes/);
      return true;
    },
  );
});
