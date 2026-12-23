// Zero-dependency Protobuf wire codec for Hachimi's native Janus (Gemini) CLI/Author.
// Supports encoding/decoding standard proto2/proto3 wire types and inspecting arbitrary wire trees.

export const WT_VARINT = 0 as const;
export const WT_I64 = 1 as const;
export const WT_LEN = 2 as const;
export const WT_I32 = 5 as const;

export type WireType =
  | typeof WT_VARINT
  | typeof WT_I64
  | typeof WT_LEN
  | typeof WT_I32;

export type ProtoField =
  | { field: number; wireType: typeof WT_VARINT; value: bigint }
  | { field: number; wireType: typeof WT_I64; value: Buffer }
  | { field: number; wireType: typeof WT_LEN; value: Buffer }
  | { field: number; wireType: typeof WT_I32; value: Buffer };

export interface DecodedVarint {
  value: bigint;
  next: number;
}

export interface GrpcFrameMessage {
  compressed: boolean;
  payload: Buffer;
}

export type ProtoJsonValue =
  | null
  | number
  | string
  | boolean
  | ProtoJsonValue[]
  | { [key: string]: ProtoJsonValue };

export type InspectProtoValue =
  | number
  | string
  | { i64: string; f64: number }
  | { i32: number; f32: number }
  | InspectProtoTree
  | InspectProtoValue[];

export interface InspectProtoTree {
  [field: string]: InspectProtoValue;
}

export type MessagePart = Buffer | null | undefined | false;

export function encodeVarint(value: number | bigint): Buffer {
  let n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

export function decodeVarint(buf: Buffer | Uint8Array, offset = 0): DecodedVarint {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > 70n) throw new Error('Protobuf varint overflow');
  }
  throw new Error('Protobuf truncated varint');
}

export function encodeTag(fieldNumber: number, wireType: number): Buffer {
  return encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

export function fieldVarint(fieldNumber: number, value: number | bigint | boolean | null | undefined): Buffer {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const v: number | bigint = typeof value === 'boolean' ? (value ? 1 : 0) : value;
  return Buffer.concat([encodeTag(fieldNumber, WT_VARINT), encodeVarint(v)]);
}

export function fieldBytes(fieldNumber: number, buf: Buffer | Uint8Array | string | null | undefined): Buffer {
  if (buf === undefined || buf === null) return Buffer.alloc(0);
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeTag(fieldNumber, WT_LEN), encodeVarint(b.length), b]);
}

export function fieldString(fieldNumber: number, str: unknown): Buffer {
  if (str === undefined || str === null) return Buffer.alloc(0);
  const b = Buffer.from(String(str), 'utf8');
  return Buffer.concat([encodeTag(fieldNumber, WT_LEN), encodeVarint(b.length), b]);
}

export function fieldMessage(fieldNumber: number, parts: Buffer | MessagePart[] | null | undefined): Buffer {
  if (parts === undefined || parts === null) return Buffer.alloc(0);
  const b = Buffer.isBuffer(parts)
    ? parts
    : Buffer.concat(parts.filter((p): p is Buffer => Buffer.isBuffer(p)));
  return Buffer.concat([encodeTag(fieldNumber, WT_LEN), encodeVarint(b.length), b]);
}

export function fieldI64(fieldNumber: number, value: number | bigint | null | undefined): Buffer {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 0);
  return Buffer.concat([encodeTag(fieldNumber, WT_I64), b]);
}

export function fieldDouble(fieldNumber: number, value: number | null | undefined): Buffer {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const b = Buffer.alloc(8);
  b.writeDoubleLE(Number(value), 0);
  return Buffer.concat([encodeTag(fieldNumber, WT_I64), b]);
}

export function fieldI32(fieldNumber: number, value: number | null | undefined): Buffer {
  if (value === undefined || value === null) return Buffer.alloc(0);
  const b = Buffer.alloc(4);
  b.writeUInt32LE(Number(value) >>> 0, 0);
  return Buffer.concat([encodeTag(fieldNumber, WT_I32), b]);
}

export function encodeMessage(parts: MessagePart[] | null | undefined): Buffer {
  return Buffer.concat((parts || []).filter((p): p is Buffer => Buffer.isBuffer(p) && p.length > 0));
}

export function encodeProtoValue(val: unknown): Buffer {
  if (val === null || val === undefined) return fieldVarint(1, 0);
  if (typeof val === 'number') return fieldDouble(2, val);
  if (typeof val === 'string') return fieldString(3, val);
  if (typeof val === 'boolean') return fieldVarint(4, val ? 1 : 0);
  if (Array.isArray(val)) return fieldMessage(6, val.map((v) => fieldMessage(1, encodeProtoValue(v))));
  if (typeof val === 'object') return fieldMessage(5, encodeProtoStruct(val as Record<string, unknown>));
  return fieldString(3, String(val));
}

export function encodeProtoStruct(obj: Record<string, unknown> | null | undefined): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(obj || {})) {
    parts.push(fieldMessage(1, [fieldString(1, k), fieldMessage(2, encodeProtoValue(v))]));
  }
  return encodeMessage(parts);
}

export function decodeProtoValue(buf: Buffer | Uint8Array): ProtoJsonValue {
  const fields = decodeFields(buf);
  for (const f of fields) {
    if (f.field === 1) return null;
    if (f.field === 2 && f.wireType === WT_I64) return f.value.readDoubleLE(0);
    if (f.field === 3 && f.wireType === WT_LEN) return f.value.toString('utf8');
    if (f.field === 4 && f.wireType === WT_VARINT) return f.value !== 0n;
    if (f.field === 5 && f.wireType === WT_LEN) return decodeProtoStruct(f.value);
    if (f.field === 6 && f.wireType === WT_LEN) {
      return decodeFields(f.value)
        .filter((x): x is Extract<ProtoField, { wireType: typeof WT_LEN }> => x.field === 1 && x.wireType === WT_LEN)
        .map((x) => decodeProtoValue(x.value));
    }
  }
  return null;
}

export function decodeProtoStruct(buf: Buffer | Uint8Array): Record<string, ProtoJsonValue> {
  const out: Record<string, ProtoJsonValue> = {};
  for (const f of decodeFields(buf)) {
    if (f.field !== 1 || f.wireType !== WT_LEN) continue;
    let key: string | null = null;
    let valBuf: Buffer | null = null;
    for (const ef of decodeFields(f.value)) {
      if (ef.field === 1 && ef.wireType === WT_LEN) key = ef.value.toString('utf8');
      else if (ef.field === 2 && ef.wireType === WT_LEN) valBuf = ef.value;
    }
    if (key !== null) out[key] = valBuf ? decodeProtoValue(valBuf) : null;
  }
  return out;
}

export function getField(fields: ProtoField[], num: number): ProtoField | null {
  return fields.find((f) => f.field === num) || null;
}

export function getFields(fields: ProtoField[], num: number): ProtoField[] {
  return fields.filter((f) => f.field === num);
}

export function getString(fields: ProtoField[], num: number): string {
  const f = getField(fields, num);
  return f && f.wireType === WT_LEN ? f.value.toString('utf8') : '';
}

export function getVarint(fields: ProtoField[], num: number, fallback = 0): number {
  const f = getField(fields, num);
  return f && f.wireType === WT_VARINT ? Number(f.value) : fallback;
}

export function getBytes(fields: ProtoField[], num: number): Buffer | null {
  const f = getField(fields, num);
  return f && f.wireType === WT_LEN ? f.value : null;
}

/** Decode raw protobuf bytes into an ordered array of { field, wireType, value }. */
export function decodeFields(buf: Buffer | Uint8Array): ProtoField[] {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < b.length) {
    const tag = decodeVarint(b, pos);
    pos = tag.next;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (field <= 0) throw new Error(`Invalid protobuf field number ${field}`);
    if (wireType === WT_VARINT) {
      const v = decodeVarint(b, pos);
      pos = v.next;
      fields.push({ field, wireType: WT_VARINT, value: v.value });
    } else if (wireType === WT_I64) {
      if (pos + 8 > b.length) throw new Error('Truncated I64');
      fields.push({ field, wireType: WT_I64, value: b.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === WT_LEN) {
      const len = decodeVarint(b, pos);
      pos = len.next;
      const n = Number(len.value);
      if (pos + n > b.length) throw new Error(`Truncated LEN (${n} bytes)`);
      fields.push({ field, wireType: WT_LEN, value: b.subarray(pos, pos + n) });
      pos += n;
    } else if (wireType === WT_I32) {
      if (pos + 4 > b.length) throw new Error('Truncated I32');
      fields.push({ field, wireType: WT_I32, value: b.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      throw new Error(`Unsupported wire type ${wireType} at field ${field}`);
    }
  }
  return fields;
}

export function isLikelyUtf8Text(buf: Buffer): boolean {
  if (!buf.length) return true;
  const s = buf.toString('utf8');
  if (Buffer.compare(Buffer.from(s, 'utf8'), buf) !== 0) return false;
  let ctrl = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) ctrl++;
  }
  return ctrl === 0;
}

/** Recursively decode protobuf bytes into a readable JSON-friendly inspection tree. */
export function inspectProto(buf: Buffer | Uint8Array, depth = 0, maxDepth = 10): InspectProtoTree {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const fields = decodeFields(b);
  const out: InspectProtoTree = {};
  for (const f of fields) {
    const k = String(f.field);
    let val: InspectProtoValue;
    if (f.wireType === WT_VARINT) {
      val = f.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(f.value) : f.value.toString();
    } else if (f.wireType === WT_I64) {
      val = { i64: f.value.readBigUInt64LE(0).toString(), f64: f.value.readDoubleLE(0) };
    } else if (f.wireType === WT_I32) {
      val = { i32: f.value.readUInt32LE(0), f32: f.value.readFloatLE(0) };
    } else {
      let nested: InspectProtoTree | null = null;
      if (depth < maxDepth && f.value.length >= 2) {
        try {
          const nf = decodeFields(f.value);
          // Heuristic: accept nested message if all fields look sane & not pure printable ASCII text
          if (nf.length > 0 && (!isLikelyUtf8Text(f.value) || nf.every((x) => x.field <= 500))) {
            // If it's clearly readable natural text without submessage structure, prefer string
            if (isLikelyUtf8Text(f.value) && f.value.length >= 4 && /^[a-zA-Z0-9_./:@\s,;:!?'"()\[\]{}+\-=#*`~<>|\\]+$/.test(f.value.toString('utf8'))) {
              nested = null;
            } else {
              nested = inspectProto(f.value, depth + 1, maxDepth);
            }
          }
        } catch {}
      }
      if (nested !== null) {
        val = nested;
      } else if (isLikelyUtf8Text(f.value)) {
        val = f.value.toString('utf8');
      } else {
        val = `<bytes:${f.value.length}:${f.value.subarray(0, 24).toString('hex')}>`;
      }
    }
    if (k in out) {
      const existing = out[k];
      if (!Array.isArray(existing)) out[k] = [existing, val];
      else existing.push(val);
    } else {
      out[k] = val;
    }
  }
  return out;
}

/** Frame a protobuf message into a 5-byte gRPC Length-Prefixed-Message frame. */
export function grpcFrame(payloadBuf: Buffer | Uint8Array | null | undefined, compressed = false): Buffer {
  const b = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || []);
  const hdr = Buffer.alloc(5);
  hdr[0] = compressed ? 1 : 0;
  hdr.writeUInt32BE(b.length, 1);
  return Buffer.concat([hdr, b]);
}

/** Incremental gRPC frame parser for streaming responses. */
export class GrpcFrameParser {
  buf: Buffer;

  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk: Buffer | Uint8Array): GrpcFrameMessage[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const messages: GrpcFrameMessage[] = [];
    while (this.buf.length >= 5) {
      const compressed = this.buf[0] !== 0;
      const len = this.buf.readUInt32BE(1);
      if (this.buf.length < 5 + len) break;
      const payload = Buffer.from(this.buf.subarray(5, 5 + len));
      this.buf = this.buf.subarray(5 + len);
      messages.push({ compressed, payload });
    }
    return messages;
  }
}
