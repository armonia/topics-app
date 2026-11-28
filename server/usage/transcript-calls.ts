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
 */
interface ParsedTranscript { size: number; ino: number; offset: number; seen: Set<string>; calls: TranscriptCall[]; cost: number }
const parsedTranscripts = new Map<string, ParsedTranscript>();
/** Rough heap cost of one parsed call: the call object plus its id in the seen set. */
const CALL_COST_BYTES = 300;
/** Heap the parsed transcripts may hold together: the least recently read go first. */
const PARSED_TRANSCRIPTS_MAX_BYTES = 48 * 1024 * 1024;
let parsedCost = 0;
/** Bytes read per step while catching up: bounds the transient buffer, whatever the file size. */
const TRANSCRIPT_READ_CHUNK = 4 * 1024 * 1024;
const LINE_FEED = 0x0a;

/**
 * Bytes of transcript ONE refresh may move through the heap, across all the
 * files it walks. The per-read chunk bounds a single buffer, but nothing
 * bounded the pass: a refresh that has a whole backlog to catch up on parsed
 * every byte of it in one synchronous pass, and the heap grows for the garbage
 * that pass makes, not for what it keeps. Measured with
 * `scripts/bench/usage-refresh-peak-rss.ts`: peak RSS tracked the corpus at
 * roughly a fifth of its size (0.7 GB of transcripts -> 221 MB, 2.8 GB ->
 * 553 MB, 5.6 GB -> 923 MB) while what the pass RETAINED stayed under 100 MB.
 * With a budget the backlog is caught up over several refreshes instead
 * (offsets are kept per file, so the next pass resumes where this one
 * stopped), and the peak stops scaling with the bytes on disk. The usage
 * numbers lag by a few cycles the first time a big backlog is read, which is
 * the price: a meter is allowed to be a minute late, a server is not allowed
 * to take the machine into swap.
 */
export const TRANSCRIPT_PASS_BUDGET_BYTES = 256 * 1024 * 1024;
let passBytesLeft = TRANSCRIPT_PASS_BUDGET_BYTES;

/** Opens one refresh's pass over the transcripts: everything it parses shares `budget` bytes. */
export function startTranscriptPass(budget: number = TRANSCRIPT_PASS_BUDGET_BYTES): void {
  passBytesLeft = budget > 0 ? budget : 0;
}

function forget(path: string): void {
  const st = parsedTranscripts.get(path);
  if (!st) return;
  parsedCost -= st.cost;
  parsedTranscripts.delete(path);
}

/**
 * Drops the least recently used entries until the cache is back under its cap,
 * but only among files that are fully caught up (`offset === size`). A file
 * still mid-read that got forgotten here would restart from byte zero on its
 * next pass, burning its share of the budget on bytes it already parsed
 * instead of moving forward: with enough files over the cap the pass never
 * converges, it oscillates below the real total forever.
 */
function evictOverCap(): void {
  for (const [path, st] of parsedTranscripts) {
    if (parsedCost <= PARSED_TRANSCRIPTS_MAX_BYTES || parsedTranscripts.size <= 1) return;
    if (st.offset < st.size) continue;
    forget(path);
  }
}

function parseTranscriptLine(line: string, st: ParsedTranscript): void {
  if (!line.includes('"usage"')) return;
  let o: { type?: string; uuid?: string; timestamp?: string; cwd?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
  try { o = JSON.parse(line); } catch { return; }
  const u = o?.message?.usage;
  if (o?.type !== "assistant" || !u) return;
  const id = o.message?.id ?? o.uuid;
  if (id && st.seen.has(id)) return;
  if (id) st.seen.add(id);
  const ts = Date.parse(o.timestamp ?? "");
  if (!Number.isFinite(ts)) return;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const cacheWrite = n(u.cache_creation_input_tokens);
  const model = o.message?.model && o.message.model !== "<synthetic>" ? o.message.model : null;
  st.calls.push({
    ts, model, cwd: o.cwd || null,
    tokens: { input: n(u.input_tokens), output: n(u.output_tokens), cacheWrite, cacheRead: n(u.cache_read_input_tokens), cacheWrite1h: n((u.cache_creation as Record<string, unknown> | undefined)?.ephemeral_1h_input_tokens) },
  });
}

/** One transcript's calls: one per `message.id` (per-block lines repeat), with the model and the `cwd` the line itself carries. */
export function readTranscript(path: string): TranscriptCall[] {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { forget(path); return []; }
  try {
    const stat = fstatSync(fd);
    let st = parsedTranscripts.get(path);
    // Shrunk or replaced: start over.
    if (st && (stat.size < st.offset || stat.ino !== st.ino)) { forget(path); st = undefined; }
    const isNew = !st;
    if (!st) st = { size: 0, ino: stat.ino, offset: 0, seen: new Set(), calls: [], cost: 0 };
    const before = st.cost;
    const offsetBefore = st.offset;
    try {
      catchUp(fd, stat.size, st);
    } finally {
      st.cost = st.calls.length * CALL_COST_BYTES;
      // Re-insert last, but only when this call actually moved the offset: a
      // file visited every pass with nothing new to parse must not look
      // "freshly touched" just for being asked about, or it would always
      // outrank, in recency, a file still mid-backlog that is genuinely due
      // for more bytes - and a fixed walk order (every caller lists its files
      // the same way each refresh) would then evict the SAME early file over
      // and over, forever starving whatever comes later in that order.
      if (isNew || st.offset !== offsetBefore) {
        parsedTranscripts.delete(path);
        parsedTranscripts.set(path, st);
      }
      parsedCost += st.cost - before;
      evictOverCap();
    }
    return st.calls;
  } finally {
    closeSync(fd);
  }
}

/** Parses the bytes past `st.offset`, working in bytes so a multi-byte character cut at a read edge is never counted as consumed. */
function catchUp(fd: number, size: number, st: ParsedTranscript): void {
  st.size = size;
  let pos = st.offset;
  if (size === pos || passBytesLeft <= 0) return;
  const chunk = Buffer.alloc(Math.min(TRANSCRIPT_READ_CHUNK, size - pos));
  let pending: Buffer = Buffer.alloc(0);
  while (pos < size && passBytesLeft > 0) {
    const got = readSync(fd, chunk, 0, Math.min(chunk.length, size - pos, passBytesLeft), pos);
    if (got <= 0) break;
    pos += got;
    passBytesLeft -= got;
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
