/** One WebSocket frame as read from a client, payload already unmasked. */
export interface Frame {
  fin: boolean;
  opcode: number;
  masked: boolean;
  payload: Buffer;
}

/** Builds one unmasked frame with FIN set, as a server sends it. */
export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  // TODO: byte 0 = FIN + opcode; byte 1 = no mask bit + the length (7-bit, or 126 + 16-bit, or 127 + 64-bit).
  void opcode;
  return payload;
}

/**
 * Reads frames from a byte stream that arrives in pieces of any size. `push` returns the frames completed by this
 * piece; the bytes of an unfinished frame stay inside until the rest arrives.
 */
export class FrameReader {
  push(chunk: Buffer): Frame[] {
    // TODO: read FIN, opcode, mask bit, length (all three forms), mask key, then unmask the payload.
    void chunk;
    return [];
  }
}
