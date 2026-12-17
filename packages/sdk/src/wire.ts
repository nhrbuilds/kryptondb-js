import { calculateObjectSize, deserialize, serialize, type Document } from "bson";

import { KryptonProtocolError } from "./errors.js";

/** The opcode of a command message on the KryptonDB wire. */
export const OP_MSG = 2013;
/** messageLength, requestID, responseTo, opCode: four little-endian int32s. */
export const HEADER_LENGTH = 16;
/** The frame cap the server advertises and enforces. */
export const MAX_MESSAGE_LENGTH = 48_000_000;
/** The largest BSON document the server accepts (`maxBsonObjectSize`). */
export const MAX_DOCUMENT_LENGTH = 16_777_216;
/** The largest number of documents one write command may carry. */
export const MAX_WRITE_BATCH_DOCUMENTS = 100_000;

/** `checksumPresent`: the frame ends with a CRC-32C of everything before it. */
const FLAG_CHECKSUM_PRESENT = 1 << 0;

/** One decoded wire message. */
export interface WireMessage {
  readonly requestId: number;
  readonly responseTo: number;
  readonly flags: number;
  readonly body: Document;
}

/**
 * Encode one OP_MSG frame: a 16-byte header, the flag bits, and a kind-0 body
 * section holding the BSON document. A client sends `responseTo: 0`; a server
 * answers with the id of the request it is replying to.
 */
export function encodeMessage(body: Document, requestId: number, responseTo = 0): Buffer {
  const payload = serializeBody(body);
  const total = HEADER_LENGTH + 4 + 1 + payload.length;
  if (total > MAX_MESSAGE_LENGTH) {
    throw new KryptonProtocolError(
      `the command encodes to ${total} bytes, past the ${MAX_MESSAGE_LENGTH}-byte frame cap the server accepts; send fewer documents per command`,
    );
  }
  const frame = Buffer.allocUnsafe(total);
  frame.writeInt32LE(total, 0);
  frame.writeInt32LE(requestId, 4);
  frame.writeInt32LE(responseTo, 8);
  frame.writeInt32LE(OP_MSG, 12);
  frame.writeUInt32LE(0, 16);
  frame.writeUInt8(0, 20);
  frame.set(payload, 21);
  return frame;
}

/**
 * Serialize a command body, refusing anything the server would reject.
 *
 * The size is measured first with `calculateObjectSize`, which reports the
 * true size. Measuring first is required, not defensive: the bson writer
 * holds its output in a fixed internal buffer and, past roughly 17 MiB,
 * truncates the document instead of failing, so serializing an oversized
 * command first would send a silently short document. A body at or under the
 * server's per-document limit can never reach that buffer size.
 */
function serializeBody(body: Document): Uint8Array {
  const size = documentLength(body);
  if (size > MAX_DOCUMENT_LENGTH) {
    throw new KryptonProtocolError(
      `the command encodes to ${size} bytes; the server accepts at most ${MAX_DOCUMENT_LENGTH} bytes per document, so send fewer or smaller documents per command`,
    );
  }
  let payload: Uint8Array;
  try {
    payload = serialize(body);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new KryptonProtocolError(
        `the command could not be encoded (${error.message}); one BSON document may be at most ${MAX_DOCUMENT_LENGTH} bytes`,
      );
    }
    throw error;
  }
  if (payload.length !== size) {
    throw new KryptonProtocolError(
      `the encoder produced ${payload.length} bytes for a ${size}-byte document; refusing to send a truncated command`,
    );
  }
  return payload;
}

/** The encoded size of one document, exactly as the BSON format counts it. */
export function documentLength(document: Document): number {
  try {
    return calculateObjectSize(document);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new KryptonProtocolError(
        `a document is too large to encode: one BSON document may be at most ${MAX_DOCUMENT_LENGTH} bytes`,
      );
    }
    throw error;
  }
}

/**
 * Read the length prefix of a frame. Returns undefined until the 4 bytes are
 * buffered.
 */
export function frameLength(header: Buffer): number | undefined {
  if (header.length < 4) return undefined;
  return header.readInt32LE(0);
}

/** Decode one complete frame exactly `messageLength` bytes long. */
export function decodeMessage(frame: Buffer): WireMessage {
  if (frame.length < HEADER_LENGTH) {
    throw new KryptonProtocolError(`frame shorter than its 16-byte header (${frame.length} bytes)`);
  }
  const messageLength = frame.readInt32LE(0);
  if (messageLength !== frame.length) {
    throw new KryptonProtocolError(
      `frame length ${messageLength} does not match the ${frame.length} bytes read`,
    );
  }
  if (messageLength < HEADER_LENGTH + 5) {
    throw new KryptonProtocolError(`frame length ${messageLength} is below the minimum`);
  }
  if (messageLength > MAX_MESSAGE_LENGTH) {
    throw new KryptonProtocolError(
      `frame length ${messageLength} exceeds the ${MAX_MESSAGE_LENGTH}-byte cap`,
    );
  }
  const requestId = frame.readInt32LE(4);
  const responseTo = frame.readInt32LE(8);
  const opCode = frame.readInt32LE(12);
  if (opCode !== OP_MSG) {
    throw new KryptonProtocolError(`unsupported opcode ${opCode}; expected OP_MSG (${OP_MSG})`);
  }
  const flags = frame.readUInt32LE(16);
  let end = messageLength;
  if ((flags & FLAG_CHECKSUM_PRESENT) !== 0) end -= 4;
  let offset = HEADER_LENGTH + 4;
  let body: Document | undefined;
  while (offset < end) {
    const kind = frame.readUInt8(offset);
    offset += 1;
    if (kind === 0) {
      if (body !== undefined) {
        throw new KryptonProtocolError("message carries more than one body section");
      }
      if (offset + 4 > end) throw new KryptonProtocolError("truncated BSON body length");
      const length = frame.readInt32LE(offset);
      if (length < 5 || offset + length > end) {
        throw new KryptonProtocolError(`invalid BSON body length ${length}`);
      }
      body = decodeBody(frame.subarray(offset, offset + length));
      offset += length;
    } else if (kind === 1) {
      // A document sequence on a reply: the server sends none, but skip it
      // rather than mis-parsing the rest of the frame.
      if (offset + 4 > end) throw new KryptonProtocolError("truncated document sequence");
      const length = frame.readInt32LE(offset);
      if (length < 4 || offset + length > end) {
        throw new KryptonProtocolError(`invalid document sequence length ${length}`);
      }
      offset += length;
    } else {
      throw new KryptonProtocolError(`unsupported section kind ${kind}`);
    }
  }
  if (body === undefined) throw new KryptonProtocolError("message carries no body section");
  return { requestId, responseTo, flags, body };
}

function decodeBody(bytes: Buffer): Document {
  try {
    return deserialize(bytes, { promoteValues: true }) as Document;
  } catch (error) {
    throw new KryptonProtocolError(
      `could not decode the reply body: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A frame header, read without a body: enough to route a reply. */
export interface FrameHeader {
  readonly messageLength: number;
  readonly requestId: number;
  readonly responseTo: number;
  readonly opCode: number;
}

export function decodeHeader(frame: Buffer): FrameHeader {
  if (frame.length < HEADER_LENGTH) {
    throw new KryptonProtocolError(`frame shorter than its 16-byte header (${frame.length} bytes)`);
  }
  return {
    messageLength: frame.readInt32LE(0),
    requestId: frame.readInt32LE(4),
    responseTo: frame.readInt32LE(8),
    opCode: frame.readInt32LE(12),
  };
}
