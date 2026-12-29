/**
 * What a call says about itself while it runs, for the row that waits for it
 * (CHAT-TOOL-20): an MCP server's progress, how much of a page has arrived.
 */

import { headUnits } from "../../lib/code-points";

/** At most one note this often; the same pace as a command's running tail. */
const NOTE_EVERY_MS = 250;

export interface RunningNote {
  /** The newest note replaces the one before it. */
  say(text: string): void;
  /** The answer is here: a note still waiting would land after it. */
  stop(): void;
}

/** The first note goes at once, then the newest one every `NOTE_EVERY_MS`. */
export function runningNote(onOutput: ((tail: string) => void) | undefined): RunningNote {
  if (!onOutput) return { say: () => {}, stop: () => {} };
  let shown: string | undefined;
  let next: string | undefined;
  let sentAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  const send = () => {
    timer = undefined;
    if (over || next === undefined || next === shown) return;
    shown = next;
    sentAt = Date.now();
    try { onOutput(shown); } catch { /* the viewer's problem, never the call's */ }
  };
  return {
    say(text) {
      next = text;
      if (over || timer) return;
      const wait = sentAt + NOTE_EVERY_MS - Date.now();
      if (wait <= 0) { send(); return; }
      timer = setTimeout(send, wait);
      timer.unref?.();
    },
    stop() {
      over = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** The longest progress message worth a row: what follows is not read there. */
const MESSAGE_CHARS = 2_000;

/**
 * An MCP `notifications/progress` in words: the server's own message, and how
 * far it is when it says out of how many. Nothing is worked out that it did not say.
 */
export function mcpProgressText(params: unknown): string | null {
  const p = (params ?? {}) as { progress?: unknown; total?: unknown; message?: unknown };
  const message = typeof p.message === "string" ? headUnits(p.message.trim(), MESSAGE_CHARS) : "";
  const done = typeof p.progress === "number" && Number.isFinite(p.progress) ? p.progress : null;
  const total = typeof p.total === "number" && Number.isFinite(p.total) && p.total > 0 ? p.total : null;
  if (done === null || total === null) return message || (done === null ? null : String(done));
  const far = Number.isInteger(done) && Number.isInteger(total) && total > 1 ? `${done}/${total}` : `${Math.floor((done / total) * 100)}%`;
  return message ? `${message} (${far})` : far;
}

/** Read a stream up to `maxBytes` and stop pulling: the rest is never downloaded. `onBytes` hears how much has arrived. */
export async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number, onBytes: (bytes: number) => void): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      onBytes(bytes);
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => { /* the other end is already gone */ });
  }
  return out + decoder.decode();
}
