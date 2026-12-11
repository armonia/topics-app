/**
 * One live terminal on the Mac, inside or outside Topics: the shape
 * `/api/live-terminals` returns (server/lib/live-terminals.ts) and the
 * tab-bar menu reads (client/src/lib/liveTerminals.ts).
 */
export type LiveTerminalSource = "topics" | "tmux" | "terminal";

export interface LiveTerminal {
  /** `topics:<id>`, `tmux:%8`, `terminal:ttys004`. */
  id: string;
  source: LiveTerminalSource;
  /** Display name: Topics session title, tmux `session:window.pane`, tab title. */
  title: string;
  /** Foreground program (`claude`, `zsh`, `node`…), when known. */
  command: string | null;
  cwd: string | null;
  /** `/dev/ttys004`, when present. */
  tty: string | null;
  /** Only Topics knows whether an agent is working; for the rest `null` = unknown. */
  busy: boolean | null;
  /** For `topics`: the PTY session id, which the client uses to foreground its tab. */
  sessionId?: string;
}

/**
 * How the Terminal.app rows of a list were obtained, so a reader can tell
 * "no tabs open" from "the tabs could not be read":
 *  - `fresh`  — from the last read, which succeeded; a newer read may still be
 *               running in the background (the list never waits for it once a good
 *               one exists), so `readAt` is what says how old the rows are;
 *  - `stale`  — the read failed or is paused, the rows are the last good list (≤ 5 min old);
 *  - `unread` — the read failed and no usable list exists: zero rows mean nothing;
 *  - `off`    — the source is disabled (not macOS, test server, env switch).
 * `readAt` is the ISO time of the last good read, `null` when there never was one.
 */
export interface TerminalAppRead {
  state: "fresh" | "stale" | "unread" | "off";
  readAt: string | null;
}
