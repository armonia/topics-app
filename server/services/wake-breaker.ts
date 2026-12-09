/**
 * THE CIRCUIT BREAKER ON WAKING A NODE.
 *
 * `pickOverflowMachine` treats a sleeping node as a target while a `node-run`
 * hook is declared, and never looked at how the last wakes went. On 2026-11-10
 * the PC was powered on but stuck at the login screen: the hook could not bring
 * it online, yet the dispatcher sent it 8 cards at 17:14 and 8 more at 17:45,
 * each one bouncing through 7 waits into backlog.
 *
 * After `WAKE_FAIL_THRESHOLD` failed wakes in a row the node stops being
 * wakeable for a window that doubles on every further failure (15, 30, 60 min,
 * capped at 4 h). One run that starts closes the breaker.
 *
 * AN OPEN WINDOW OUTLIVES THE PROCESS (`persistNodeBreakers`). It used to live
 * in memory on purpose, "a restart gives the node one fresh try"; but the
 * production server restarts at every land that touches `server/`, many times
 * a day, and every restart handed the broken node that fresh try again: 27
 * cards moved onto one broken PC on 21/11. A window still open is adopted at
 * boot with its failure count, so the next failure keeps doubling it; an
 * expired one is dropped, and a missing or unreadable file is an empty state.
 *
 * THE WINDOW YIELDS TO A PROOF OF LIFE. The timer alone shut 4 seats on 28/11
 * while the PC was awake and beating every 30 s (a node-prep veto counted as a
 * failed wake). A beat of the machine itself that is newer than the last failure
 * and younger than `WAKE_BEAT_FRESH_MS` closes the window; the failure count
 * stays, so a new failure still doubles it. It holds only for a machine whose
 * beat comes from the node (`nodeOwnBeat`): the cloud row is refreshed by this
 * server and proves no run starts there (14/11), so it stays on the timer.
 *
 * `createWakeBreaker` is the same algorithm wired a second time, on its own
 * state, for a node that is already awake and goes mute mid-run
 * (`task-dispatcher-remote-node.ts`'s `hangBreaker`): the two must not share
 * one map, or a run that merely STARTS on a node still hung from the last
 * burial would close a breaker that tracks something else entirely. They share
 * the file only, each in its own section.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const WAKE_FAIL_THRESHOLD = 2;
export const WAKE_OPEN_BASE_MS = 15 * 60_000;
export const WAKE_OPEN_MAX_MS = 4 * 3_600_000;

/** `lastFailureAt` is the instant of the latest failure: a beat only proves life if it came after it. */
interface BreakerState { fails: number; openUntil: number; lastFailureAt: number }

/** A node's own beat younger than this is a proof of life (the probe beats every 30 s). */
export const WAKE_BEAT_FRESH_MS = 90_000;

/** The machine's own beat in ms, or null: the cloud row is refreshed by this server, so its beat proves nothing (14/11). */
export function nodeOwnBeat(
  row: { baseUrl: string | null; lastHeartbeatAt: string | null },
  isCloud: (baseUrl: string) => boolean,
): number | null {
  if (!row.baseUrl || isCloud(row.baseUrl)) return null;
  const at = Date.parse(row.lastHeartbeatAt ?? "");
  return Number.isFinite(at) ? at : null;
}

/**
 * An open window yields to a proof of life: a beat of the machine itself that came AFTER
 * the last failure and is still fresh. The one rule, also read by the loss counter
 * (`server/lib/lifecycle-losses.ts`), so the bar and the dispatcher agree on "idle".
 */
export function beatClosesWindow(lastFailureAt: number, beat: number | null, now: number): boolean {
  return beat !== null && beat > lastFailureAt && now - beat < WAKE_BEAT_FRESH_MS;
}

/** What the file holds: one section per breaker, machine id -> state. Read as untrusted. */
type BreakerFile = Record<string, Record<string, (Partial<BreakerState> & Partial<ProbeState>) | null> | null>;

function readBreakerFile(path: string): BreakerFile {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as BreakerFile) : {};
  } catch { return {}; }
}

/** `name` is this breaker's section in the file it may be persisted to. */
export function createWakeBreaker(
  name: string,
  clock: () => number = Date.now,
  /** The machine's own last beat in ms, null when it has none that counts. Absent = the breaker answers to its timer only. */
  initialLiveness: ((machineId: string) => number | null) | null = null,
) {
  let liveness = initialLiveness;
  const state = new Map<string, BreakerState>();
  let file: string | null = null;
  /** Rewrite this breaker's section, leaving the other one as it is. */
  function save(): void {
    if (!file) return;
    try {
      const all = readBreakerFile(file);
      all[name] = Object.fromEntries(state);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(all));
    } catch { /* The file only carries the window across a restart: a failed write never fails the breaker. */ }
  }
  /**
   * The end of the open window, or null when closed. The window yields to a proof of
   * life: a beat of the machine itself that came AFTER the last failure and is still
   * fresh says the node is up, whatever the wake said (28/11: veto on a PC that was
   * awake). The failure count stays, so the next failure still doubles the window.
   */
  function window(machineId: string): number | null {
    const s = state.get(machineId);
    const now = clock();
    if (!s || s.openUntil <= now) return null;
    if (beatClosesWindow(s.lastFailureAt, liveness?.(machineId) ?? null, now)) return null;
    return s.openUntil;
  }
  return {
    /** A wake that did not bring the node online (hook veto, node not ready). */
    failure(machineId: string): void {
      const s = state.get(machineId) ?? { fails: 0, openUntil: 0, lastFailureAt: 0 };
      s.fails += 1;
      s.lastFailureAt = clock();
      if (s.fails >= WAKE_FAIL_THRESHOLD) {
        const ms = Math.min(WAKE_OPEN_BASE_MS * 2 ** (s.fails - WAKE_FAIL_THRESHOLD), WAKE_OPEN_MAX_MS);
        s.openUntil = clock() + ms;
      }
      state.set(machineId, s);
      save();
    },
    /** A run started on the node: it is reachable again. */
    success(machineId: string): void { if (state.delete(machineId)) save(); },
    /** A fresh beat of the machine itself, whatever the breaker says: the node is up, so a hook veto is not a failed wake. */
    alive(machineId: string): boolean {
      const beat = liveness?.(machineId) ?? null;
      return beat !== null && clock() - beat < WAKE_BEAT_FRESH_MS;
    },
    /** The liveness proof is wired once at boot (it reads the machine store). */
    useLiveness(fn: ((machineId: string) => number | null) | null): void { liveness = fn; },
    /** The last wake of this node failed and no run has started on it since (the count survives a closed window). */
    hasFailed(machineId: string): boolean {
      const s = state.get(machineId);
      return !!s && s.fails > 0 && !beatClosesWindow(s.lastFailureAt, liveness?.(machineId) ?? null, clock());
    },
    /** True while the node must not be chosen as a sleeping target. */
    isOpen(machineId: string): boolean { return window(machineId) !== null; },
    /** When the breaker closes again, for the note on the card (null = closed). */
    openUntil(machineId: string): number | null { return window(machineId); },
    /**
     * From now on this breaker also lives in `path`: the windows a previous
     * process left open there are adopted, and every change is written back.
     */
    persistTo(path: string): void {
      file = path;
      for (const [machineId, s] of Object.entries(readBreakerFile(path)[name] ?? {})) {
        const fails = s?.fails;
        const openUntil = s?.openUntil;
        // A file written before `lastFailureAt` existed reads as 0: any fresh beat then outranks it.
        const lastFailureAt = typeof s?.lastFailureAt === "number" ? s.lastFailureAt : 0;
        // An expired window is kept too: the count and the instant of the failure outlive the timer
        // (`hasFailed`), so a restart never gives a node whose last wake failed a fresh start.
        if (typeof fails === "number" && fails > 0 && typeof openUntil === "number") state.set(machineId, { fails, openUntil, lastFailureAt });
      }
    },
  };
}

export const WAKE_PROBE_BASE_MS = 3_600_000;
export const WAKE_PROBE_MAX_MS = 12 * 3_600_000;

interface ProbeState { lastAt: number; fails: number }

/**
 * THE WAKE PROBE: waking a sleeping node is separate from giving it a card. The dispatcher
 * may try to wake it, at most once per interval (1 h, doubling while no beat of the node
 * follows the last probe, capped at 12 h); a card goes there only once the node beats.
 * The last probe and its count are written to the breakers' file, so a restart does not
 * start a fresh series.
 */
export function createWakeProbe(clock: () => number = Date.now) {
  const state = new Map<string, ProbeState>();
  let liveness: ((machineId: string) => number | null) | null = null;
  let file: string | null = null;
  function save(): void {
    if (!file) return;
    try {
      const all = readBreakerFile(file);
      all.probe = Object.fromEntries(state);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(all));
    } catch { /* a failed write never blocks the dispatcher */ }
  }
  return {
    /** May a wake be tried now? */
    due(machineId: string): boolean {
      const s = state.get(machineId);
      return !s || clock() - s.lastAt >= Math.min(WAKE_PROBE_BASE_MS * 2 ** s.fails, WAKE_PROBE_MAX_MS);
    },
    /** A wake is being tried now: the series restarts when the node beat since the previous one. */
    begin(machineId: string): void {
      const prev = state.get(machineId);
      const beat = liveness?.(machineId) ?? null;
      const answered = !prev || (beat !== null && beat > prev.lastAt);
      state.set(machineId, { lastAt: clock(), fails: answered ? 0 : prev.fails + 1 });
      save();
    },
    /** A node that beat again starts a fresh series. */
    forget(machineId: string): void { if (state.delete(machineId)) save(); },
    /** A beat newer than the last probe: the node answered, so its series restarts at zero (backoff cleared). */
    settle(machineId: string): void {
      const s = state.get(machineId);
      const beat = liveness?.(machineId) ?? null;
      if (s && beat !== null && beat > s.lastAt) this.forget(machineId);
    },
    /** When the next probe may run (ms), or null when none ran. */
    nextAt(machineId: string): number | null {
      const s = state.get(machineId);
      return s ? s.lastAt + Math.min(WAKE_PROBE_BASE_MS * 2 ** s.fails, WAKE_PROBE_MAX_MS) : null;
    },
    lastAt(machineId: string): number | null { return state.get(machineId)?.lastAt ?? null; },
    useLiveness(fn: ((machineId: string) => number | null) | null): void { liveness = fn; },
    persistTo(path: string): void {
      file = path;
      for (const [machineId, s] of Object.entries(readBreakerFile(path).probe ?? {})) {
        if (typeof s?.lastAt === "number" && typeof s.fails === "number") state.set(machineId, { lastAt: s.lastAt, fails: s.fails });
      }
    },
  };
}

export const wakeProbe = createWakeProbe();

/** The one breaker the dispatcher and the remote-node launcher share. */
export const wakeBreaker = createWakeBreaker("wake");

/**
 * A node that accepts runs and then answers no poll of them: its own state,
 * written by `task-dispatcher-remote-node.ts` (see `createWakeBreaker` above).
 */
export const hangBreaker = createWakeBreaker("hang");

/** The file, under the server's state dir, that carries both breakers across a restart. */
export const NODE_BREAKERS_FILE = "node-breakers.json";

/** At boot, before the dispatcher's first tick: both breakers adopt `path` (see the header). */
export function persistNodeBreakers(path: string): void {
  wakeBreaker.persistTo(path);
  hangBreaker.persistTo(path);
  wakeProbe.persistTo(path);
}

/**
 * Whether either breaker keeps NEW cards away from this machine, a node or the
 * cloud row (`pickOverflowMachine` reads it for both). The overflow and
 * the reassignment read this one answer: a hung node closed only to the launch
 * still got cards moved onto it, which then waited there up to 4 h while other
 * machines had free seats (21/11).
 */
export function nodeBlocked(machineId: string): boolean {
  return wakeBreaker.isOpen(machineId) || hangBreaker.isOpen(machineId);
}
