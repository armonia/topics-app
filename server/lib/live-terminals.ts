/**
 * live-terminals — ALL live terminals on the Mac, not just Topics' own.
 *
 * WHY IT EXISTS. Topics can read and write its own PTYs (`/api/terminal/
 * sessions/:id/screen|send`, the MCP `session_*` tools), but a `claude`
 * opened by hand in Terminal.app or inside tmux did not exist for Topics: the
 * UI could not see it, no agent could reach it, the phone could not drive it.
 * On 10/15 there were four sessions in Terminal.app and two in tmux, against
 * zero visible.
 *
 * THREE SOURCES, one shape (`LiveTerminal`):
 *  - `topics`   — Topics' PTYs (provided by the caller, the server already has them);
 *  - `tmux`     — every pane of the tmux server (`list-panes -a`): read with
 *                 `capture-pane`, written with `send-keys`;
 *  - `terminal` — every Terminal.app tab, via AppleScript: `contents` for the
 *                 screen, `do script … in tab` for writing.
 *
 * Warp, iTerm and the rest stay out on purpose: Warp has no interface
 * for reading or writing a tab, the others do not run on this Mac.
 *
 * IDENTITY is stable across reads: the tmux pane id (`%8`) and the
 * Terminal tab tty (`ttys004`). A tab index changes when another one
 * closes; the tty does not.
 *
 * EVERYTHING IS ASYNC and has a timeout: the server has a single loop, and a hung
 * osascript must not stall chats. A failing source never takes the others
 * with it: tmux drops out of the list, Terminal.app keeps its last good list
 * (up to 5 minutes, flagged `stale`, minus the tabs whose session is gone).
 */
import { execFile } from "node:child_process";
import { basename } from "node:path";

import type { LiveTerminal, LiveTerminalSource, TerminalAppRead } from "../../shared/live-terminals";
import { createChangeLogger } from "./log-on-change";
import { LSOF } from "./system-bins";

export interface LiveScreen {
  id: string;
  text: string;
}

/** Runs external commands: replaceable in tests. */
export type Runner = (file: string, args: string[], opts?: { timeoutMs?: number }) => Promise<string>;

export const defaultRunner: Runner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: opts?.timeoutMs ?? 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      // The reason of a failure lives in stderr: the first line of err.message is only the command line.
      if (err) reject(Object.assign(err, { stderr: String(stderr ?? "") }));
      else resolve(String(stdout));
    });
  });

// ── tmux ─────────────────────────────────────────────────────────────────────

const TMUX_FORMAT = [
  "#{pane_id}", "#{session_name}", "#{window_index}", "#{pane_index}",
  "#{pane_tty}", "#{pane_current_command}", "#{pane_current_path}", "#{window_name}",
].join("\t");

/** One row per pane of `tmux list-panes -a -F TMUX_FORMAT`. Malformed rows are skipped. */
export function parseTmuxPanes(stdout: string): LiveTerminal[] {
  const out: LiveTerminal[] = [];
  for (const line of stdout.split("\n")) {
    const f = line.split("\t");
    if (f.length < 8 || !/^%\d+$/.test(f[0])) continue;
    const [paneId, session, win, pane, tty, cmd, cwd] = f;
    out.push({
      id: `tmux:${paneId}`,
      source: "tmux",
      title: `${session}:${win}.${pane}`,
      command: cmd || null,
      cwd: cwd || null,
      tty: tty || null,
      busy: null,
    });
  }
  return out;
}

/**
 * The tmux args pointing at the right server. `TOPICS_TMUX_SOCKET`
 * exists for the test server, which must neither see nor touch the user's real
 * sessions: same boundary as the isolated HOME.
 *
 * `-u` because the production server runs under launchd with no UTF-8 locale:
 * there tmux prints the tabs of TMUX_FORMAT as `_`, every row looked malformed
 * and the list came back without a single pane (10/15).
 */
export function tmuxBase(): string[] {
  const sock = process.env.TOPICS_TMUX_SOCKET;
  return sock ? ["-u", "-S", sock] : ["-u"];
}

// ── Terminal.app ─────────────────────────────────────────────────────────────

// `is running` BEFORE every `tell`: a `tell application "Terminal"` to a
// closed Terminal OPENS it, and a listing that lights up windows on the Mac
// would be worse than no listing.
// Terminal.app may hold a window that answers -1728 to everything (31/12): it is skipped,
// or that one window leaves the whole list empty.
const TERMINAL_LIST_SCRIPT = `
if application "Terminal" is not running then return ""
set out to ""
tell application "Terminal"
  repeat with w in windows
    try
      repeat with t in tabs of w
        set out to out & (tty of t) & (character id 9) & (custom title of t) & linefeed
      end repeat
    end try
  end repeat
end tell
return out`;

const TERMINAL_READ_SCRIPT = `
on run argv
  if application "Terminal" is not running then return "__missing__"
  tell application "Terminal"
    repeat with w in windows
      set n to 0
      try
        set n to count tabs of w
      end try
      repeat with i from 1 to n
        if tty of tab i of w is (item 1 of argv) then return contents of tab i of w
      end repeat
    end repeat
  end tell
  return "__missing__"
end run`;

// Tabs are indexed (`tab i of w`), not iterated (`repeat with t in tabs`):
// with the loop variable, `contents of t` is the REFERENCE'S CONTENT
// (i.e. "tab 1 of window id …"), not the tab text.
// `do script` in an existing tab types the text into its input and presses Enter.
// There is no no-Enter variant: that is why writing to Terminal
// only accepts text to send, and control keys stay with tmux and Topics.
const TERMINAL_SEND_SCRIPT = `
on run argv
  if application "Terminal" is not running then return "missing"
  tell application "Terminal"
    repeat with w in windows
      set n to 0
      try
        set n to count tabs of w
      end try
      repeat with i from 1 to n
        if tty of tab i of w is (item 1 of argv) then
          do script (item 2 of argv) in tab i of w
          return "ok"
        end if
      end repeat
    end repeat
  end tell
  return "missing"
end run`;

/** `tty<TAB>title` per line, the TERMINAL_LIST_SCRIPT output. */
export function parseTerminalTabs(stdout: string): Array<{ tty: string; title: string }> {
  const out: Array<{ tty: string; title: string }> = [];
  for (const line of stdout.split("\n")) {
    const [tty, title = ""] = line.split("\t");
    if (!tty || !tty.startsWith("/dev/")) continue;
    out.push({ tty: tty.trim(), title: title.trim() });
  }
  return out;
}

// ── Foreground process per tty ──────────────────────────────────────────

export interface ForegroundProc { pid: number; command: string }

/** The `ps` columns every scan reads, in this order. */
export const PS_ARGS = ["-A", "-o", "pid=,ppid=,tt=,tpgid=,comm="];

/** One process of `ps PS_ARGS` that sits on a tty (`??` rows are skipped). */
export interface TtyProc { pid: number; ppid: number; tty: string; tpgid: number; command: string }

export function parsePs(psOut: string): TtyProc[] {
  const out: TtyProc[] = [];
  for (const line of psOut.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(-?\d+)\s+(.+)$/);
    if (!m || m[3] === "??") continue;
    out.push({
      pid: Number(m[1]), ppid: Number(m[2]), tty: `/dev/tty${m[3]}`, tpgid: Number(m[4]),
      command: basename(m[5].trim()).replace(/^-/, ""),
    });
  }
  return out;
}

/**
 * The foreground process of each tty, from ONE `ps` call.
 *
 * Foreground is the process group the terminal declares (`tpgid`), and its
 * leader is the process with `pid == tpgid`: it is `claude` even when it has
 * ten `node` children in the same group underneath. Taking "a process with `+`"
 * returned a random child.
 */
export function parseForeground(procs: TtyProc[]): Map<string, ForegroundProc> {
  const byTty = new Map<string, ForegroundProc>();
  for (const p of procs) if (p.pid === p.tpgid) byTty.set(p.tty, { pid: p.pid, command: p.command });
  return byTty;
}

/**
 * Who opened the session on each tty: the process on it whose parent is NOT on
 * it, i.e. the `login` Terminal.app spawned for the tab (else the lowest such
 * pid). It identifies the tab better than the tty does: macOS hands a freed tty
 * straight to the next process that asks, so "the tty has a process" can be a
 * different terminal on the same number.
 */
export function parseSessionOpeners(procs: TtyProc[]): Map<string, number> {
  const ttyOf = new Map(procs.map((p) => [p.pid, p.tty] as const));
  const best = new Map<string, TtyProc>();
  for (const p of procs) {
    if (ttyOf.get(p.ppid) === p.tty) continue;
    const cur = best.get(p.tty);
    const better = !cur
      || (p.command === "login" && cur.command !== "login")
      || ((p.command === "login") === (cur.command === "login") && p.pid < cur.pid);
    if (better) best.set(p.tty, p);
  }
  return new Map([...best].map(([tty, p]) => [tty, p.pid]));
}

/** `lsof -Fpn` → pid → cwd. */
export function parseLsofCwd(out: string): Map<number, string> {
  const res = new Map<number, string>();
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) res.set(pid, line.slice(1));
  }
  return res;
}

// ── The service ──────────────────────────────────────────────────────────────

export interface LiveTerminalsDeps {
  /** Topics' PTYs, already in the right shape. */
  topics: () => LiveTerminal[];
  /** Screen and writing for Topics' PTYs: owned by the terminals route. */
  topicsScreen: (sessionId: string) => Promise<string | null>;
  topicsSend: (sessionId: string, data: string) => boolean;
  run?: Runner;
  /** List cache. Short: a list of live things, read only by whoever watches it. */
  ttlMs?: number;
  now?: () => number;
  /** External sources enabled. The test server turns Terminal.app off: the real tabs are not its own. */
  sources?: { tmux?: boolean; terminal?: boolean };
  log?: (msg: string, err?: unknown) => void;
}

export interface LiveTerminalsService {
  list(opts?: { force?: boolean }): Promise<LiveTerminal[]>;
  screen(id: string): Promise<LiveScreen | null>;
  /**
   * `enter` = press Enter after the text. Returns false when the terminal is gone,
   * and throws SendRefusedError when the terminal is there but cannot take that input.
   */
  send(id: string, text: string, opts?: { enter?: boolean }): Promise<boolean>;
  /** How the Terminal.app rows of the last list were obtained: fresh, reused, or not read at all. */
  terminalAppRead(): TerminalAppRead;
}

/**
 * The terminal exists, but it does not accept this input (Terminal.app: text only
 * with Enter). Whoever writes must be told: a 404 would make them think the terminal is gone.
 */
export class SendRefusedError extends Error {}

// 4 s, not 1.5: on a loaded Mac a healthy osascript took longer than 1.5 s and
// was killed, flapping "killed / reachable again" in the log. Nobody waits for
// it once a good list exists (the read runs in the background, see
// scanTerminal), and there is one call per scan at most (list cached 2 s, 60 s
// pause after a failure), so a longer wait costs little.
const TERMINAL_LIST_TIMEOUT_MS = 4000;
const TERMINAL_PAUSE_MS = 60_000;
// A failed or paused read reuses the last good tab list up to this age: one
// slow osascript emptied the list for a minute and readers took the open tabs
// for closed (12/10, 20:18). Past it the old list says nothing true any more.
const TERMINAL_STALE_MAX_MS = 5 * 60_000;

/**
 * One-line reason of a failed command: the first non-empty stderr line when
 * present, else the first message line unless it is Node's "Command failed:"
 * preamble (which only repeats the command), else nothing.
 */
function terminalFailureReason(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  if (typeof stderr === "string") {
    const line = stderr.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
    if (line) return line;
  }
  const first = String((err as Error)?.message ?? err).split("\n")[0].trim();
  return first.startsWith("Command failed:") ? "" : first;
}

/**
 * `code=… killed=… signal=…` of a failed command, each field only when the
 * error carries a value: an exit code (1) or an errno (ENOENT) is often the
 * only clue, while Bun's ENOENT has no killed/signal at all and printed them
 * as "undefined".
 */
function terminalFailureFacts(err: unknown): string {
  const e = err as { code?: unknown; killed?: unknown; signal?: unknown } | null;
  const facts: string[] = [];
  for (const field of ["code", "killed", "signal"] as const) {
    const value = e?.[field];
    if (value !== undefined && value !== null) facts.push(`${field}=${String(value)}`);
  }
  return facts.join(" ");
}

/** osascript's code for "Not authorized to send Apple events": the Automation permission is denied. */
const NOT_AUTHORIZED_CODE = /\(-1743\)/;

/**
 * All the text of a failed command, stderr and message: osascript can print a
 * warning before its error, and a rejection may carry no stderr at all, so a
 * code is looked for here rather than in the one-line reason.
 */
function terminalFailureText(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  return `${typeof stderr === "string" ? stderr : ""}\n${String((err as Error)?.message ?? err)}`;
}

export function createLiveTerminals(deps: LiveTerminalsDeps): LiveTerminalsService {
  const run = deps.run ?? defaultRunner;
  const ttlMs = deps.ttlMs ?? 2000;
  const now = deps.now ?? Date.now;
  const tmuxOn = deps.sources?.tmux ?? true;
  const terminalOn = deps.sources?.terminal ?? process.platform === "darwin";
  const log = deps.log ?? ((m: string, e?: unknown) => console.warn("[live-terminals] " + m, e ?? ""));

  let cache: LiveTerminal[] = [];
  let cachedAt = 0;
  let inflight: Promise<LiveTerminal[]> | null = null;
  // Without the Automation permission osascript hangs until killed: after a
  // failure Terminal.app is skipped for a while, or every list waits for it.
  let terminalPausedUntil = 0;
  // The failure line is printed when it changes, and again after the change
  // logger's heartbeat while the same failure lasts; `null` forgets it, so the
  // same failure after a recovery is news again.
  const logTerminalFailure = createChangeLogger((line) => log(line), now);
  let terminalFailing = false;
  // Last successful Terminal.app read, kept raw: rows are rebuilt on every
  // scan because enrich() mutates them in place. `openers` is tty → pid of the
  // tab's session opener, from the `ps` right after that read (`null`: ps failed).
  let lastTabs: {
    tabs: Array<{ tty: string; title: string }>;
    at: number;
    openers: Map<string, number> | null;
  } | null = null;
  let terminalReading: Promise<void> | null = null;
  // Set when the first read since boot has ended, whatever its outcome.
  let terminalReadOnce = false;
  let terminalRead: TerminalAppRead = { state: terminalOn ? "unread" : "off", readAt: null };

  async function scanTmux(): Promise<LiveTerminal[]> {
    if (!tmuxOn) return [];
    try {
      return parseTmuxPanes(await run("tmux", [...tmuxBase(), "list-panes", "-a", "-F", TMUX_FORMAT]));
    } catch (err) {
      // No tmux server running is the normal case, not an error worth logging.
      if (!/no server running|error connecting/i.test(String(err))) log("tmux non risponde", err);
      return [];
    }
  }

  function terminalRows(tabs: Array<{ tty: string; title: string }>): LiveTerminal[] {
    return tabs.map((t) => ({
      id: `terminal:${basename(t.tty)}`,
      source: "terminal" as const,
      title: t.title,
      command: null,
      cwd: null,
      tty: t.tty,
      busy: null,
    }));
  }

  /**
   * The last good tab list when young enough, else nothing; records how it was
   * obtained. `stale` means the last attempt failed (or the source is paused):
   * the rows are memory from before it. A read still in flight does not make
   * them stale, the source is not known to be failing; `readAt` says their age.
   */
  function lastGoodTerminalRows(): LiveTerminal[] {
    const readAt = lastTabs ? new Date(lastTabs.at).toISOString() : null;
    if (lastTabs && now() - lastTabs.at <= TERMINAL_STALE_MAX_MS) {
      terminalRead = { state: terminalFailing ? "stale" : "fresh", readAt };
      return terminalRows(lastTabs.tabs);
    }
    terminalRead = { state: "unread", readAt };
    return [];
  }

  /**
   * One Terminal.app read: osascript, then `ps` for who opened each tab's
   * session, taken right after the read so it describes the same tabs. Shared
   * by every caller while in flight, and it never rejects: the outcome lands
   * in `lastTabs` or in the pause. Nobody awaits it once the first read is
   * done, so a throw left loose (a log that fails, say) would be an unhandled
   * rejection, and server.ts exits the process on those.
   */
  function readTerminal(): Promise<void> {
    terminalReading ??= (async () => {
      try {
        const tabs = parseTerminalTabs(await run("osascript", ["-e", TERMINAL_LIST_SCRIPT], { timeoutMs: TERMINAL_LIST_TIMEOUT_MS }));
        const at = now();
        let openers: Map<string, number> | null = null;
        try { openers = parseSessionOpeners(parsePs(await run("ps", PS_ARGS))); } catch { /* no identity: the weaker check stands in */ }
        lastTabs = { tabs, at, openers };
        // Back to reachable: announce the recovery once.
        if (terminalFailing) {
          terminalFailing = false;
          logTerminalFailure("terminal", null);
          log("Terminal.app di nuovo raggiungibile");
        }
      } catch (err) {
        terminalPausedUntil = now() + TERMINAL_PAUSE_MS;
        terminalFailing = true;
        // One compact line per distinct failure: reason plus exit/kill facts.
        // Never pass the full error object to the log.
        const reason = terminalFailureReason(err);
        // A kill is the timeout and gets the two hypotheses (slow Mac, or the
        // Automation permission pending/denied). An immediate failure says its
        // own reason; -1743 is the one whose cause is certain, so it is named.
        const what = (err as { killed?: unknown })?.killed === true
          ? `osascript ucciso dopo ${TERMINAL_LIST_TIMEOUT_MS} ms (Mac lento, o permesso di Automazione in attesa/negato)`
          : NOT_AUTHORIZED_CODE.test(terminalFailureText(err))
            ? "osascript fallito (permesso di Automazione negato)"
            : "osascript fallito";
        const facts = terminalFailureFacts(err);
        logTerminalFailure("terminal", `Terminal.app: ${what}${reason ? ": " + reason : ""}${facts ? " " + facts : ""}`);
      }
    })()
      .catch((err) => {
        try { log("lettura di Terminal.app interrotta", err); } catch { /* the log itself throws: nothing left to tell */ }
      })
      .finally(() => { terminalReading = null; terminalReadOnce = true; });
    return terminalReading;
  }

  /**
   * Stale-while-revalidate: with a good list younger than 5 minutes the rows
   * come from it at once and the read runs in the background, for the next
   * list. A GET used to wait up to the 4 s timeout, and a reader with a 3 s
   * timeout (usage-hub) lost every row, Topics' own included.
   *
   * Only the very first read after boot is waited for, when there is nothing
   * to answer with yet. After a failure (pause over, Automation denied, an
   * outage past 5 minutes) the list answers at once with no Terminal.app rows
   * and says so (`unread`), while the read starts again behind it.
   */
  async function scanTerminal(): Promise<LiveTerminal[]> {
    if (!terminalOn) return [];
    if (now() >= terminalPausedUntil) {
      const reading = readTerminal();
      if (!terminalReadOnce) await reading;
    }
    return lastGoodTerminalRows();
  }

  /**
   * Foreground program and folder, for sources that do not report them.
   * Returns the tty processes it read (`null` when `ps` was not read), so the
   * Terminal.app tabs can be identified against the same reading.
   */
  async function enrich(rows: LiveTerminal[]): Promise<TtyProc[] | null> {
    const ttys = rows.filter((r) => r.tty);
    if (!ttys.length) return null;
    let fg: Map<string, ForegroundProc>;
    let procs: TtyProc[];
    try {
      procs = parsePs(await run("ps", PS_ARGS));
      fg = parseForeground(procs);
    } catch { return null; }
    const pids: number[] = [];
    for (const r of ttys) {
      const p = fg.get(r.tty!);
      if (!p) continue;
      // tmux already gives the command, but as the process title: claude calls
      // itself "2.1.296". `ps -o comm` reports the real name.
      r.command = p.command;
      if (!r.cwd) pids.push(p.pid);
    }
    if (!pids.length) return procs;
    try {
      const cwds = parseLsofCwd(await run(LSOF, ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")]));
      for (const r of ttys) {
        const p = fg.get(r.tty!);
        if (p && !r.cwd) r.cwd = cwds.get(p.pid) ?? null;
      }
    } catch { /* without a folder the row is still useful */ }
    return procs;
  }

  /**
   * Whether a stale Terminal.app row is still the tab it was. Its session
   * opener must be alive and still on that tty: a tab closed during the outage
   * loses it, even when another process has already reopened the same tty.
   * Only when ps failed on the good read (no openers at all) the check falls
   * back to "the tty has some process"; a tab that had no process then has no
   * identity to check, and goes.
   */
  function staleTabAlive(tty: string, procs: TtyProc[]): boolean {
    const openers = lastTabs?.openers;
    if (!openers) return procs.some((p) => p.tty === tty);
    const opener = openers.get(tty);
    return opener !== undefined && procs.some((p) => p.pid === opener && p.tty === tty);
  }

  async function scan(): Promise<LiveTerminal[]> {
    const [tmux, terminal] = await Promise.all([scanTmux(), scanTerminal()]);
    let external = [...tmux, ...terminal];
    // A Topics PTY has a tty too: when tmux runs inside, the tmux pane
    // and the Topics session are two doors onto the same thing, and both
    // should show. Terminal tabs can never be Topics ones.
    const procs = await enrich(external);
    // Stale Terminal.app rows are a memory, not a reading: a tab closed during
    // the outage goes now, not after 5 minutes. Without a `ps` reading nothing
    // can be checked, and the rows stay.
    if (terminalRead.state === "stale" && procs) {
      external = external.filter((r) => r.source !== "terminal" || (r.tty !== null && staleTabAlive(r.tty, procs)));
    }
    let topics: LiveTerminal[] = [];
    try { topics = deps.topics(); } catch (err) { log("roster Topics illeggibile", err); }
    return [...topics, ...external];
  }

  async function list(opts?: { force?: boolean }): Promise<LiveTerminal[]> {
    const t = now();
    if (!opts?.force && cachedAt !== 0 && t - cachedAt < ttlMs) return cache;
    // Two concurrent reads (two clients open on the menu) share one scan.
    if (!inflight) {
      inflight = scan()
        .then((rows) => { cache = rows; cachedAt = now(); return rows; })
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  function parseId(id: string): { source: LiveTerminalSource; key: string } | null {
    const m = id.match(/^(topics|tmux|terminal):(.+)$/);
    if (!m) return null;
    const key = m[2];
    // The key ends up in tmux and osascript arguments: only accept
    // the shape that source produces, so an id cannot become an option.
    if (m[1] === "tmux" && !/^%\d+$/.test(key)) return null;
    if (m[1] === "terminal" && !/^ttys\d+$/.test(key)) return null;
    return { source: m[1] as LiveTerminalSource, key };
  }

  async function screen(id: string): Promise<LiveScreen | null> {
    const p = parseId(id);
    if (!p) return null;
    try {
      if (p.source === "topics") {
        const text = await deps.topicsScreen(p.key);
        return text == null ? null : { id, text };
      }
      if (p.source === "tmux") {
        // `-J` rejoins margin-wrapped lines: a long path stays one line.
        const text = await run("tmux", [...tmuxBase(), "capture-pane", "-p", "-J", "-t", p.key]);
        return { id, text: trimTrailingBlank(text) };
      }
      const text = await run("osascript", ["-e", TERMINAL_READ_SCRIPT, `/dev/${p.key}`]);
      if (text.startsWith("__missing__")) return null;
      return { id, text: trimTrailingBlank(text) };
    } catch {
      return null;
    }
  }

  async function send(id: string, text: string, opts?: { enter?: boolean }): Promise<boolean> {
    const p = parseId(id);
    if (!p) return false;
    const enter = opts?.enter ?? true;
    // Before the try: the try turns every error into "gone", and this terminal is still there.
    if (p.source === "terminal" && !enter) {
      throw new SendRefusedError("Terminal.app accepts text only with Enter (enter must be true)");
    }
    try {
      if (p.source === "topics") return deps.topicsSend(p.key, enter ? text + "\r" : text);
      if (p.source === "tmux") {
        const base = [...tmuxBase(), "send-keys", "-t", p.key];
        // `-l`: the text arrives LITERAL. Without it, "Enter" or "C-c" typed in a
        // message would become keys. Enter goes in a separate call
        // for the same reason.
        if (text) await run("tmux", [...base, "-l", "--", text]);
        if (enter) await run("tmux", [...base, "Enter"]);
        return true;
      }
      const res = await run("osascript", ["-e", TERMINAL_SEND_SCRIPT, `/dev/${p.key}`, text]);
      return res.trim() === "ok";
    } catch {
      // Pane closed meanwhile, tab gone: for the writer that means "gone".
      return false;
    } finally {
      // The screen changed: the next list must not reuse the stale one.
      cachedAt = 0;
    }
  }

  return { list, screen, send, terminalAppRead: () => terminalRead };
}

function trimTrailingBlank(text: string): string {
  // AppleScript returns lines with classic-Mac CR.
  return text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}
