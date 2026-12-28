/**
 * transcript-usage.ts — incremental, deduplicated usage accounting for Claude
 * Code transcripts (JSONL).
 *
 * Why this exists (vs the old inline sum in server.ts):
 * - Claude Code writes ONE usage line PER CONTENT BLOCK of the same API
 *   response, all sharing the same `message.id` and identical usage numbers.
 *   Summing every line overcounts ~2-2.5x. We count each message.id once
 *   (first occurrence wins — duplicate rows are verified identical).
 * - `cache_read_input_tokens` is the dominant share of real consumption
 *   (~60% measured) and was previously invisible. It is tracked separately:
 *   `billableTokens` keeps the historical semantics (input+output+cacheWrite)
 *   so the board chip stays comparable turn-over-turn, cacheRead rides along
 *   for the breakdown tooltip.
 * - The live board ticker polls every 4s; re-reading a multi-MB transcript
 *   each tick is O(file). This reader keeps a per-path byte offset and parses
 *   only appended bytes (transcripts are append-only).
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { Buffer } from "node:buffer";
import { apiCallCostUsd } from "../usage/pricing";

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  /**
   * La quota di `cacheWriteTokens` scritta con TTL a UN'ORA, che costa 2× un token
   * fresco invece di 1.25×.
   *
   * Il TTL sta scritto nell'usage (`cache_creation.ephemeral_1h_input_tokens`) e
   * non va inferito dal tempo fra le richieste. Tariffare tutto a 1.25× — quello
   * che si faceva prima, perché si credeva che la CLI aggregasse le due durate —
   * sottostimava il conto: su una sessione reale il 100% delle scritture era a
   * un'ora, e il costo passava da $149,69 a $175,75.
   *
   * Sottoinsieme di `cacheWriteTokens`, non un addendo: la quota a cinque minuti
   * è la differenza fra i due.
   */
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  /** input + output + cacheWrite, deduplicated — the board-facing counter. */
  billableTokens: number;
  /**
   * The session's cost in USD, each call priced on its own with the model that
   * served it. Haiku 5.5 picks its rate card per request, so the totals above
   * cannot be priced as one request. Absent when a call that consumed tokens had
   * no model with a price: the caller then prices the totals.
   */
  costUsd?: number;
  /**
   * The last model call the transcript holds: how many tokens its prompt was
   * (`input + cache read + cache written`) and which model served it. The
   * context of the session, as the provider reported it; absent before the
   * first call that consumed anything.
   */
  lastCall?: { contextTokens: number; model: string | null };
}

export const ZERO_USAGE: SessionUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  cacheReadTokens: 0,
  billableTokens: 0,
  costUsd: 0,
});

interface PathState {
  byteOffset: number;
  /** Tail bytes of the last read that didn't end in \n (line mid-write).
   *  Kept as raw bytes: a chunk boundary can split a multi-byte UTF-8 char. */
  partial: Buffer;
  /** message.id values already counted (bounded FIFO). */
  seenIds: Set<string>;
  totals: { input: number; output: number; cacheWrite: number; cacheWrite1h: number; cacheRead: number };
  /** Sum of each call's price; null once a call could not be priced. */
  costUsd: number | null;
  lastCall: { contextTokens: number; model: string | null } | null;
}

const MAX_SEEN_IDS = 8192;
const MAX_TRACKED_PATHS = 128;
const READ_CHUNK = 1 << 20; // 1MB

function freshState(): PathState {
  return { byteOffset: 0, partial: Buffer.alloc(0), seenIds: new Set(), totals: { input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0 }, costUsd: 0, lastCall: null };
}

export function createTranscriptUsageReader(): {
  read(path: string): SessionUsage;
  /** `null`: a file is there, it cannot be read, and nothing of it was ever counted. */
  tryRead(path: string): SessionUsage | null;
} {
  const states = new Map<string, PathState>();

  function accountLine(state: PathState, line: string): void {
    if (!line.includes('"usage"')) return;
    let j: any;
    try { j = JSON.parse(line); } catch { return; /* partial line already buffered; anything else is noise */ }
    const msg = j?.message;
    const u = msg?.usage;
    if (!u || typeof u !== "object") return;
    const id: string | undefined = msg.id ?? j.requestId;
    if (id) {
      if (state.seenIds.has(id)) return; // duplicate content-block row of a counted response
      state.seenIds.add(id);
      if (state.seenIds.size > MAX_SEEN_IDS) {
        // FIFO eviction: ids are chronological, old ones can't reappear.
        const first = state.seenIds.values().next().value;
        if (first !== undefined) state.seenIds.delete(first);
      }
    }
    const call = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
      // The one-hour bucket comes split out by the provider: read, not guessed.
      cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
    };
    state.totals.input += call.input;
    state.totals.output += call.output;
    state.totals.cacheWrite += call.cacheWrite;
    state.totals.cacheWrite1h += call.cacheWrite1h;
    state.totals.cacheRead += call.cacheRead;
    const prompt = call.input + call.cacheRead + call.cacheWrite;
    // A call that consumed nothing (the CLI's `<synthetic>` lines) says nothing of the context.
    if (prompt > 0) state.lastCall = { contextTokens: prompt, model: typeof msg.model === "string" ? msg.model : null };
    // A call that consumed nothing (the CLI's `<synthetic>` lines) has no price
    // to miss.
    if (state.costUsd === null || call.input + call.output + call.cacheWrite + call.cacheRead <= 0) return;
    const model = typeof msg.model === "string" ? msg.model : null;
    const usd = apiCallCostUsd(model, { ...call, fastMode: u.speed === "fast" });
    state.costUsd = usd === null ? null : state.costUsd + usd;
  }

  function toUsage(state: PathState): SessionUsage {
    const { input, output, cacheWrite, cacheWrite1h, cacheRead } = state.totals;
    return {
      inputTokens: input,
      outputTokens: output,
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: cacheWrite1h,
      cacheReadTokens: cacheRead,
      billableTokens: input + output + cacheWrite,
      ...(state.costUsd !== null ? { costUsd: state.costUsd } : {}),
      ...(state.lastCall ? { lastCall: state.lastCall } : {}),
    };
  }

  function tryRead(path: string): SessionUsage | null {
      let size: number;
      try { size = statSync(path).size; } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          const known = states.get(path);
          return known && known.byteOffset > 0 ? toUsage(known) : null;
        }
        // Vanished transcript: drop state so a recreated file re-reads from 0.
        states.delete(path);
        return ZERO_USAGE;
      }
      let state = states.get(path);
      if (!state) {
        state = freshState();
        states.set(path, state);
        if (states.size > MAX_TRACKED_PATHS) {
          const oldest = states.keys().next().value;
          if (oldest !== undefined && oldest !== path) states.delete(oldest);
        }
      }
      if (size < state.byteOffset) {
        // Transcript replaced/truncated (compaction): recount from scratch.
        Object.assign(state, freshState());
      }
      if (size === state.byteOffset) return toUsage(state);
      /** What was counted, or `null` when nothing ever was. */
      const counted = () => (state.byteOffset > 0 ? toUsage(state) : null);

      let fd: number;
      try { fd = openSync(path, "r"); } catch { return counted(); }
      try {
        const buf = Buffer.alloc(Math.min(READ_CHUNK, size - state.byteOffset));
        while (state.byteOffset < size) {
          const want = Math.min(buf.length, size - state.byteOffset);
          const got = readSync(fd, buf, 0, want, state.byteOffset);
          if (got <= 0) break;
          state.byteOffset += got;
          const chunk = Buffer.concat([state.partial, buf.subarray(0, got)]);
          const lastNl = chunk.lastIndexOf(0x0a);
          if (lastNl < 0) { state.partial = chunk; continue; }
          state.partial = Buffer.from(chunk.subarray(lastNl + 1));
          for (const line of chunk.toString("utf8", 0, lastNl).split("\n")) accountLine(state, line);
        }
      } catch {
        // Unreadable past this point: what was counted stands.
      } finally {
        closeSync(fd);
      }
      return counted();
  }

  return { tryRead, read: (path: string) => tryRead(path) ?? ZERO_USAGE };
}
