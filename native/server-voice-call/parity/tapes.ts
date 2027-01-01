/**
 * The recorded calls and bridge sessions, packed to fit in the cases file: a
 * brotli of `{strings, tapes}` in base64. The audio repeats, so every long string
 * is in `strings` once and `{"~": i}` stands for it; the instant of an input is
 * `d`, the difference from the one before.
 */
import { brotliDecompressSync } from "node:zlib";

export interface Recorded {
  kind: "call" | "bridge";
  label: string;
  entries: any[];
  outcome: unknown;
}

const map = (v: any, ref: (i: number) => unknown): any => {
  if (Array.isArray(v)) return v.map((x) => map(x, ref));
  if (!v || typeof v !== "object") return v;
  if ("~" in v) return ref(v["~"]);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, map(x, ref)]));
};

export function unpack(packed: string): Recorded[] {
  const { strings, tapes } = JSON.parse(brotliDecompressSync(Buffer.from(packed, "base64")).toString("utf8"));
  const long = map(tapes, (i) => strings[i]) as Recorded[];
  for (const tape of long) {
    let last = 0;
    for (const e of tape.entries) {
      if (typeof e.in?.d !== "number") continue;
      const { d, ...rest } = e.in;
      last += d;
      e.in = { ...rest, t: last };
    }
  }
  return long;
}
