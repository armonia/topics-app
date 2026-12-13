import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { CallTokens } from "./project-calls";

export type TranscriptCall = { ts: number; tokens: CallTokens; model: string | null; cwd: string | null };

/**
 * What was already parsed of one transcript: the calls, the ids seen and the
 * byte offset just past the last complete line. A transcript only grows by
 * appending, so a later read parses the new bytes alone. Reading every file of
 * the week whole on each refresh moved gigabytes through the server's heap
 * (the 2.8 GB of transcripts of one project took the process to 3-6 GB for a
 * few seconds, once a minute).
 *
 * WHY THE CALLS ARE PACKED NUMBERS. The cache is read in a cycle: every
 * refresh walks every file of the week in the same order. A least recently
 * used cache facing a cycle larger than itself misses on EVERY read, so the
 * moment the week's calls stopped fitting, each refresh parsed every transcript
 * from byte zero again (measured 2026-12-03 with the budget forced below the
 * working set: 1.1-1.6 s per 0.5 GB, 70% of it in JSON.parse, toString and
 * Buffer.concat, and the server's [LAG] lines did not drop after the quota was
 * shared per minute). One call as two objects with their own strings plus its
 * id in a seen set weighed about 310 bytes of retained heap; packed it is one
 * double and `FIELDS` 32-bit integers, about 40 bytes, so the same budget holds
 * several times more calls and the week fits.
 *
 * WHY ONLY THE LAST IDS. Claude Code writes one line per content block of a
 * message, and the blocks of one message are consecutive: across 1,129
 * transcripts (0.8 GB) every one of 25,784 repeated ids came right after its
 * first line. A short ring of recent ids dedupes them without a set that grows
 * with the file.
 */
interface ParsedTranscript {
  size: number;
  ino: number;
  offset: number;
  /** 53-bit hashes of the last `RECENT_IDS` message ids counted, as a ring. */
  recent: Float64Array;
  recentNext: number;
  /** Per call: its timestamp, and `FIELDS` integers; `count` calls used. */
  times: Float64Array;
  nums: Uint32Array;
  count: number;
  /** Model and cwd strings, interned per file: a call stores their index, 0 = none. */
  labels: Array<string | null>;
  labelIndex: Map<string, number>;
  cost: number;
}
const parsedTranscripts = new Map<string, ParsedTranscript>();
/** Per call: input, output, cacheWrite, cacheRead, cacheWrite1h, model label, cwd label. */
const FIELDS = 7;
/** How many recent message ids a repeated block line is checked against. */
const RECENT_IDS = 32;
const MAX_TOKEN_COUNT = 0xffff_ffff;
/** Heap of one file's entry besides its arrays (state object, label map, path key): measured about 2 KB. */
const FILE_COST_BYTES = 2048;
/** Heap the parsed transcripts may hold together: the least recently read go first. */
const PARSED_TRANSCRIPTS_MAX_BYTES = 48 * 1024 * 1024;
let parsedCost = 0;
let warnedFull = false;
/** Bytes read per step while catching up: bounds the transient buffer, whatever the file size. */
const TRANSCRIPT_READ_CHUNK = 4 * 1024 * 1024;
const LINE_FEED = 0x0a;

function costOf(st: ParsedTranscript): number {
  return FILE_COST_BYTES + st.times.byteLength + st.nums.byteLength + st.recent.byteLength;
}

function forget(path: string): void {
  const st = parsedTranscripts.get(path);
  if (!st) return;
  parsedCost -= st.cost;
  parsedTranscripts.delete(path);
}

function label(st: ParsedTranscript, value: string | null | undefined): number {
  if (!value) return 0;
  let i = st.labelIndex.get(value);
  if (i === undefined) {
    i = st.labels.length;
    st.labels.push(value);
    st.labelIndex.set(value, i);
  }
  return i;
}

function idHash(id: string): number {
  return Number(BigInt.asUintN(53, BigInt(Bun.hash(id))));
}

function parseTranscriptLine(line: string, st: ParsedTranscript): void {
  if (!line.includes('"usage"')) return;
  let o: { type?: string; uuid?: string; timestamp?: string; cwd?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
  try { o = JSON.parse(line); } catch { return; }
  const u = o?.message?.usage;
  if (o?.type !== "assistant" || !u) return;
  const id = o.message?.id ?? o.uuid;
  if (id) {
    const hash = idHash(id);
    if (st.recent.includes(hash)) return;
    st.recent[st.recentNext] = hash;
    st.recentNext = (st.recentNext + 1) % RECENT_IDS;
  }
  const ts = Date.parse(o.timestamp ?? "");
  if (!Number.isFinite(ts)) return;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), MAX_TOKEN_COUNT) : 0);
  const model = o.message?.model && o.message.model !== "<synthetic>" ? o.message.model : null;
  if (st.count === st.times.length) {
    // Grows by a quarter: a file appended every minute pays little slack.
    const capacity = Math.max(16, Math.ceil(st.times.length * 1.25));
    const times = new Float64Array(capacity);
    times.set(st.times);
    const nums = new Uint32Array(capacity * FIELDS);
    nums.set(st.nums);
    st.times = times;
    st.nums = nums;
  }
  st.times[st.count] = ts;
  const at = st.count * FIELDS;
  const d = st.nums;
  d[at] = n(u.input_tokens);
  d[at + 1] = n(u.output_tokens);
  d[at + 2] = n(u.cache_creation_input_tokens);
  d[at + 3] = n(u.cache_read_input_tokens);
  d[at + 4] = n((u.cache_creation as Record<string, unknown> | undefined)?.ephemeral_1h_input_tokens);
  d[at + 5] = label(st, model);
  d[at + 6] = label(st, o.cwd);
  st.count++;
}

/** Brings one transcript's parsed state up to date with the file, or null when it cannot be opened. */
function refresh(path: string): ParsedTranscript | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { forget(path); return null; }
  try {
    const stat = fstatSync(fd);
    let st = parsedTranscripts.get(path);
    // Shrunk or replaced: start over.
    if (st && (stat.size < st.offset || stat.ino !== st.ino)) { forget(path); st = undefined; }
    if (!st) st = { size: 0, ino: stat.ino, offset: 0, recent: new Float64Array(RECENT_IDS).fill(-1), recentNext: 0, times: new Float64Array(0), nums: new Uint32Array(0), count: 0, labels: [null], labelIndex: new Map(), cost: 0 };
    const before = st.cost;
    try {
      catchUp(fd, stat.size, st);
    } finally {
      st.cost = costOf(st);
      // Re-insert last: the map order is the recency order.
      parsedTranscripts.delete(path);
      parsedTranscripts.set(path, st);
      parsedCost += st.cost - before;
      while (parsedCost > PARSED_TRANSCRIPTS_MAX_BYTES && parsedTranscripts.size > 1) {
        if (!warnedFull) {
          warnedFull = true;
          // Past this point a refresh cycle evicts what it reads next: every refresh parses again from the start.
          console.warn(`[usage] transcript cache over ${PARSED_TRANSCRIPTS_MAX_BYTES >> 20} MB across ${parsedTranscripts.size} files: refreshes re-read evicted transcripts`);
        }
        forget(parsedTranscripts.keys().next().value!);
      }
    }
    return st;
  } finally {
    closeSync(fd);
  }
}

function callAt(st: ParsedTranscript, i: number): TranscriptCall {
  const d = st.nums;
  const at = i * FIELDS;
  return {
    ts: st.times[i]!,
    model: st.labels[d[at + 5]!] ?? null,
    cwd: st.labels[d[at + 6]!] ?? null,
    tokens: { input: d[at]!, output: d[at + 1]!, cacheWrite: d[at + 2]!, cacheRead: d[at + 3]!, cacheWrite1h: d[at + 4]! },
  };
}

/** One transcript's calls: one per `message.id` (per-block lines repeat), with the model and the `cwd` the line itself carries. */
export function readTranscript(path: string): TranscriptCall[] {
  const st = refresh(path);
  if (!st) return [];
  const out: TranscriptCall[] = [];
  for (let i = 0; i < st.count; i++) out.push(callAt(st, i));
  return out;
}

/** Parses the bytes past `st.offset`, working in bytes so a multi-byte character cut at a read edge is never counted as consumed. */
function catchUp(fd: number, size: number, st: ParsedTranscript): void {
  st.size = size;
  let pos = st.offset;
  if (size === pos) return;
  const chunk = Buffer.alloc(Math.min(TRANSCRIPT_READ_CHUNK, size - pos));
  let pending: Buffer = Buffer.alloc(0);
  while (pos < size) {
    const got = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
    if (got <= 0) break;
    pos += got;
    pending = Buffer.concat([pending, chunk.subarray(0, got)]);
    const lastNl = pending.lastIndexOf(LINE_FEED);
    if (lastNl < 0) continue;
    for (const line of pending.subarray(0, lastNl).toString("utf8").split("\n")) parseTranscriptLine(line, st);
    pending = pending.subarray(lastNl + 1);
    // The offset is the byte after the last newline: a half line is read again next time.
    st.offset = pos - pending.length;
  }
  // A last line with no newline yet counts when it is already a whole record.
  if (pending.length) {
    const tail = pending.toString("utf8");
    try { JSON.parse(tail); parseTranscriptLine(tail, st); st.offset = pos; } catch { /* still being written */ }
  }
}
