// The arguments of a tool call while the model is still writing them.
//
// The server announces a call again at every piece of its arguments, each time
// with all the arguments so far: one edit measured 91 announcements growing
// from 310 bytes to 7.5 KB, one every 95 ms. Each one makes a new message, so
// each one redraws the whole turn in flight. On 200 s of real frames that was
// 45% of every component React ran, and the garbage WebKit collects late.
//
// An announcement REPLACES the previous one, so drawing only the newest loses
// nothing. The first is drawn at once, then at most one per PARTIAL_INPUT_MS.
// The complete call is never held, and it drops the partial still waiting.

import type { ToolCall } from '../types';

/** Long enough to drop most redraws, short enough to still read as being written. */
export const PARTIAL_INPUT_MS = 300;

interface OpenRow { timer: ReturnType<typeof setTimeout>; draw: (() => void) | null }

export class PartialToolInputs {
  private readonly rows = new Map<string, OpenRow>();

  /** True when this announcement waits: `draw` runs later, unless a newer one takes its place. */
  hold(sessionKey: string, toolCall: ToolCall, draw: () => void): boolean {
    const key = `${sessionKey}\n${toolCall.id}`;
    const open = this.rows.get(key);
    if (!toolCall.inputStreaming) {
      if (open) clearTimeout(open.timer);
      this.rows.delete(key);
      return false;
    }
    if (open) { open.draw = draw; return true; }
    this.rows.set(key, { timer: this.arm(key), draw: null });
    return false;
  }

  /** Forgets what waits: the window is going away, the server holds the call. */
  clear(): void {
    for (const row of this.rows.values()) clearTimeout(row.timer);
    this.rows.clear();
  }

  private arm(key: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      const row = this.rows.get(key);
      if (!row) return;
      if (!row.draw) { this.rows.delete(key); return; }
      const { draw } = row;
      row.draw = null;
      row.timer = this.arm(key);
      draw();
    }, PARTIAL_INPUT_MS);
  }
}
