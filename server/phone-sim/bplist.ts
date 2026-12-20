/** Minimal binary plist codec: only the types the WebKit Remote Inspector protocol uses. */

export function encodeProperties(root: unknown): Buffer {
  let next = 0;
  const chunks: Buffer[] = [];
  const offsets: number[] = [];
  let pos = 8;
  const entries: { v: unknown; refs: number[] }[] = [];
  const walk = (v: unknown): number => {
    const id = next++;
    const entry: { v: unknown; refs: number[] } = { v, refs: [] };
    entries[id] = entry;
    if (Array.isArray(v)) entry.refs = v.map(walk);
    else if (v && typeof v === "object" && !Buffer.isBuffer(v)) {
      const keys: number[] = [];
      const vals: number[] = [];
      for (const [k, x] of Object.entries(v)) { keys.push(walk(k)); vals.push(walk(x)); }
      entry.refs = [...keys, ...vals];
    }
    return id;
  };
  walk(root);
  const refSize = entries.length > 255 ? 2 : 1;
  const ref = (n: number) => { const b = Buffer.alloc(refSize); if (refSize === 1) b.writeUInt8(n); else b.writeUInt16BE(n); return b; };
  const head = (tag: number, len: number): Buffer => {
    if (len < 15) return Buffer.from([(tag << 4) | len]);
    const lengthBytes = len < 256 ? Buffer.from([0x10, len]) : (() => { const b = Buffer.alloc(3); b[0] = 0x11; b.writeUInt16BE(len, 1); return b; })();
    return Buffer.concat([Buffer.from([(tag << 4) | 0xf]), lengthBytes]);
  };
  for (const { v, refs } of entries) {
    let b: Buffer;
    if (typeof v === "string") {
      const ascii = [...v].every((ch) => (ch.codePointAt(0) ?? 0) < 128);
      b = ascii ? Buffer.concat([head(0x5, v.length), Buffer.from(v, "ascii")]) : (() => {
        const u = Buffer.from(v, "utf16le").swap16();
        return Buffer.concat([head(0x6, u.length / 2), u]);
      })();
    } else if (typeof v === "boolean") b = Buffer.from([v ? 0x09 : 0x08]);
    else if (typeof v === "number") {
      if (Number.isInteger(v) && v >= 0 && v < 2 ** 32) { b = Buffer.alloc(5); b[0] = 0x12; b.writeUInt32BE(v, 1); }
      else if (Number.isInteger(v)) { b = Buffer.alloc(9); b[0] = 0x13; b.writeBigInt64BE(BigInt(v), 1); }
      else { b = Buffer.alloc(9); b[0] = 0x23; b.writeDoubleBE(v, 1); }
    } else if (Buffer.isBuffer(v)) b = Buffer.concat([head(0x4, v.length), v]);
    else if (Array.isArray(v)) b = Buffer.concat([head(0xa, v.length), ...refs.map(ref)]);
    else b = Buffer.concat([head(0xd, refs.length / 2), ...refs.map(ref)]);
    offsets.push(pos);
    chunks.push(b);
    pos += b.length;
  }
  const offSize = pos < 256 ? 1 : pos < 65536 ? 2 : 4;
  const table = Buffer.alloc(offsets.length * offSize);
  offsets.forEach((o, i) => (offSize === 1 ? table.writeUInt8(o, i) : offSize === 2 ? table.writeUInt16BE(o, i * 2) : table.writeUInt32BE(o, i * 4)));
  const trailer = Buffer.alloc(32);
  trailer[6] = offSize;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(entries.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([Buffer.from("bplist00"), ...chunks, table, trailer]);
}

export function decodeProperties(bytes: Buffer): unknown {
  if (bytes.subarray(0, 8).toString() !== "bplist00") throw new Error("not a binary plist");
  const t = bytes.subarray(bytes.length - 32);
  const offSize = t[6];
  const refSize = t[7];
  const count = Number(t.readBigUInt64BE(8));
  const top = Number(t.readBigUInt64BE(16));
  const tableAt = Number(t.readBigUInt64BE(24));
  const readUInt = (at: number, size: number) => { let n = 0; for (let i = 0; i < size; i++) n = n * 256 + bytes[at + i]; return n; };
  const offsetOf = (i: number) => readUInt(tableAt + i * offSize, offSize);
  const lenAt = (at: number): { len: number; start: number } => {
    const low = bytes[at] & 0xf;
    if (low !== 0xf) return { len: low, start: at + 1 };
    const size = 1 << (bytes[at + 1] & 0xf);
    return { len: readUInt(at + 2, size), start: at + 2 + size };
  };
  void count;
  const parse = (i: number): unknown => {
    const at = offsetOf(i);
    const tag = bytes[at] >> 4;
    const low = bytes[at] & 0xf;
    switch (tag) {
      case 0x0: return low === 9 ? true : low === 8 ? false : null;
      case 0x1: { const size = 1 << low; return size > 6 ? Number(bytes.readBigInt64BE(at + 1)) : readUInt(at + 1, size); }
      case 0x2: return low === 3 ? bytes.readDoubleBE(at + 1) : bytes.readFloatBE(at + 1);
      case 0x3: return bytes.readDoubleBE(at + 1);
      case 0x4: { const { len, start } = lenAt(at); return Buffer.from(bytes.subarray(start, start + len)); }
      case 0x5: { const { len, start } = lenAt(at); return bytes.toString("ascii", start, start + len); }
      case 0x6: { const { len, start } = lenAt(at); return Buffer.from(bytes.subarray(start, start + len * 2)).swap16().toString("utf16le"); }
      case 0x8: return bytes.toString("hex", at + 1, at + 1 + low + 1);
      case 0xa: case 0xc: {
        const { len, start } = lenAt(at);
        return Array.from({ length: len }, (_, k) => parse(readUInt(start + k * refSize, refSize)));
      }
      case 0xd: {
        const { len, start } = lenAt(at);
        const out: Record<string, unknown> = {};
        for (let k = 0; k < len; k++) {
          const key = parse(readUInt(start + k * refSize, refSize)) as string;
          out[key] = parse(readUInt(start + (len + k) * refSize, refSize));
        }
        return out;
      }
      default: throw new Error(`unsupported plist tag ${tag.toString(16)}`);
    }
  };
  return parse(top);
}
