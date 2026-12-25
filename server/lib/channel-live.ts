/**
 * Tells the windows that a linked channel has moved: a message in, an answer
 * out, a turn over, the service down or back. The frame carries no content: each
 * window asks again for the channels it may see.
 *
 * Nothing is read while no window is connected or no project has a channel.
 */
import { statSync } from "node:fs";

export interface ChannelLiveDeps {
  path: () => string;
  signature: (path: string) => string;
  health: () => Promise<string>;
  /** A window is connected and a project has a channel. */
  wanted: () => boolean;
  broadcast: (frame: { type: "channels:changed"; at: number }) => void;
  intervalMs?: number;
}

const stamp = (file: string) => { try { const s = statSync(file); return `${s.size}:${s.mtimeMs}`; } catch { return "-"; } };

export function createChannelLive(deps: ChannelLiveDeps) {
  let files = "";
  let feed = "";
  let last: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;

  async function tick(): Promise<void> {
    if (busy || !deps.wanted()) return;
    busy = true;
    try {
      const path = deps.path();
      // The file's own stamp first: opening it is for when it moved.
      const now = `${stamp(path)}|${stamp(`${path}-wal`)}`;
      if (now !== files) { files = now; feed = deps.signature(path); }
      const next = `${feed}#${await deps.health()}`;
      // The first beat speaks too: a window may have read the column before it, and what came in between would be the
      // baseline and never told.
      if (next !== last) deps.broadcast({ type: "channels:changed", at: Date.now() });
      last = next;
    } catch { /* the next beat reads again */ } finally { busy = false; }
  }

  return {
    tick,
    start() {
      timer ??= setInterval(() => { void tick(); }, deps.intervalMs ?? 3_000);
      (timer as { unref?: () => void }).unref?.();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
