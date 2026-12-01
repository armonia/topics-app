import type { FileHandle } from "node:fs/promises";

/** Bytes read per pass of a tail: a backlog drains one window per sweep instead of landing in the heap at once. */
export const TAIL_WINDOW_BYTES = 16 * 1024 * 1024;
/** A single line longer than this is skipped (and warned about) rather than held whole in memory. */
export const TAIL_LINE_HARD_CAP_BYTES = 256 * 1024 * 1024;
const LINE_FEED = 0x0a;

export interface TailWindow {
  /** Complete, non-empty lines of this window. */
  lines: string[];
  /** Bytes consumed from `from`: always ends just past a line feed (or past a skipped over-long line). */
  consumedBytes: number;
  /** Bytes the window held in memory at its widest: what one pass cost the heap. */
  heldBytes: number;
}

/**
 * Reads the complete lines of a transcript between `from` and `size`, at most
 * one window of bytes at a time. The offset arithmetic is done on BYTES, so a
 * multi-byte character cut at the window edge is never counted as consumed.
 *
 * Why it exists: the tails used to allocate `size - offset` bytes in one
 * `Buffer.alloc` and decode the lot to a string, so a transcript that grew by a
 * gigabyte between two sweeps cost several gigabytes of heap in one tick.
 */
export async function readTailWindow(
  fh: FileHandle,
  from: number,
  size: number,
  opts: { windowBytes?: number; hardCapBytes?: number; onSkip?: (bytes: number) => void } = {},
): Promise<TailWindow> {
  const hardCap = opts.hardCapBytes ?? TAIL_LINE_HARD_CAP_BYTES;
  let want = Math.min(size - from, opts.windowBytes ?? TAIL_WINDOW_BYTES);
  for (;;) {
    if (want <= 0) return { lines: [], consumedBytes: 0, heldBytes: 0 };
    const chunk = Buffer.alloc(want);
    const { bytesRead } = await fh.read(chunk, 0, want, from);
    const lastNl = chunk.subarray(0, bytesRead).lastIndexOf(LINE_FEED);
    if (lastNl !== -1) {
      const lines = chunk.toString("utf-8", 0, lastNl).split("\n").filter((l) => l.length > 0);
      return { lines, consumedBytes: lastNl + 1, heldBytes: bytesRead };
    }
    // A short read is the end of the file (truncated or replaced after the stat): widening cannot find more bytes.
    if (bytesRead < want) return { lines: [], consumedBytes: 0, heldBytes: bytesRead };
    // No line end in the window: the file simply has no complete line yet, or one line is wider than the window.
    if (from + bytesRead >= size && want >= size - from) return { lines: [], consumedBytes: 0, heldBytes: bytesRead };
    if (want >= hardCap) {
      opts.onSkip?.(bytesRead);
      return { lines: [], consumedBytes: bytesRead, heldBytes: bytesRead };
    }
    want = Math.min(size - from, want * 2, hardCap);
  }
}

/** A pass holding more than this is worth a log line: when the heap spikes, it names the transcript. */
const BIG_TAIL_LOG_BYTES = 8 * 1024 * 1024;

export function noteBigTailRead(path: string, heldBytes: number): void {
  if (heldBytes >= BIG_TAIL_LOG_BYTES) console.warn(`[tail-window] a pass held ${Math.round(heldBytes / 1048576)} MB of ${path}`);
}
