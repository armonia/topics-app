/**
 * THE MACHINE-WIDE CEILING ON TURNS WORKING TOGETHER.
 *
 * On 24/12 53 chats and cards worked at once on a 12-core Mac, load 90: new
 * cards had a brake, while a chat resumed after a restart or woken by a
 * sub-agent, a mail or a cron always started. This is the one count of the
 * turns open on this machine, chats included.
 *
 * - A person's message never asks: it always starts.
 * - A turn that starts BY ITSELF asks `admit` and starts at once while the
 *   machine is easy, in GROUPS (`waveSize` every `waveMs`): after a restart the
 *   chats come back a few at a time, not all in the same second.
 * - On a busy machine (many turns open, much load per core, the heat ladder)
 *   the line moves ONE AT A TIME, with `pauseMs` between two starts to see what
 *   the first one weighs; the chat says it waits (`onQueued`). The load average
 *   alone proves nothing: it counts processes that live for a moment, and stays
 *   high for a whole night with a third of the CPU free.
 * - There it stops only when no room is left: CPU measured full, memory or
 *   temperature at their limit, `mostActive` turns open. A machine that cannot
 *   be measured lets turns through.
 * - Who has a person waiting goes first, then who has waited longest.
 *
 * A CHAT CUT MID-WORK (its last turn ended in error) does not queue like new
 * work: it held a place when it fell. After `resumeWaitMs` it starts over a
 * full machine, one every `resumeEveryMs` and never past `resumeCeiling`, so
 * many cuts at once still come back as a line. Memory and temperature hold it
 * like the others.
 *
 * PROGRESS IS GUARANTEED: with nothing open the head of the line starts whatever
 * the load says (an outside load must not stall everything), and a waiter older
 * than `maxWaitMs` starts whatever is full (a parent blocked on its own child
 * must not deadlock the line), still one every `pauseMs` on a busy machine. That age is counted from the first time
 * the session got in line, across restarts (`lineMarks`): releases are often,
 * and a wait that began again at each one might never end.
 *
 * A turn the CLI opens by itself (its own cron, a Monitor) cannot be held: it
 * has already started. It is counted, so the others wait for it.
 */

export interface TurnCeilingConfig {
  /** Turns open together from which self-started ones start one at a time. */
  maxActive: number;
  /** Turns open together from which none starts by itself. */
  mostActive: number;
  /** 1-minute load per core, as a percentage, above which they start one at a time. */
  loadCeilingPct: number;
  /** CPU of the whole machine from which none starts by itself. */
  cpuFullPct: number;
  /** Between two starts on a busy machine. */
  pauseMs: number;
  /** Self-started turns admitted per group. */
  waveSize: number;
  /** Length of a group's window. */
  waveMs: number;
  /** A waiter older than this starts over the ceiling or not, after the pause. */
  maxWaitMs: number;
  /** The wait after which the resume of a cut chat starts over a full machine. */
  resumeWaitMs: number;
  /** Between two resumes started that way. */
  resumeEveryMs: number;
  /** Turns open together from which not even a resume starts early. */
  resumeCeiling: number;
  /** An admission not yet visible among the open turns holds its place this long. */
  reservationMs: number;
  /** How often the line is looked at again while somebody waits. */
  pollMs: number;
}

/** The knobs from the core count. `TOPICS_MAX_ACTIVE_TURNS` overrides the ceiling (0 = off, decided at boot). */
export function turnCeilingDefaults(cores: number, env: Record<string, string | undefined> = process.env): TurnCeilingConfig {
  const c = Math.max(1, Math.floor(cores) || 1);
  const raw = env.TOPICS_MAX_ACTIVE_TURNS;
  const asked = raw == null || raw.trim() === "" ? NaN : Number(raw);
  const limit = Number.isFinite(asked) && asked > 0 ? Math.floor(asked) : null;
  const maxActive = limit ?? Math.max(2, c);
  return {
    maxActive,
    // A number somebody asked for is a limit; ours only slows the line down.
    mostActive: limit ?? 2 * maxActive,
    loadCeilingPct: 150,
    cpuFullPct: 90,
    pauseMs: 20_000,
    waveSize: Math.max(2, Math.round(c / 3)),
    waveMs: 30_000,
    maxWaitMs: 20 * 60_000,
    resumeWaitMs: 60_000,
    resumeEveryMs: 60_000,
    // A little room over ours; a number set by hand is not exceeded.
    resumeCeiling: limit ?? 2 * maxActive + Math.max(2, Math.round(c / 3)),
    reservationMs: 60_000,
    pollMs: 2_000,
  };
}

/** The machine as the heat ladder last saw it, answered from memory. Nothing known: nothing held. */
export interface HeatReading {
  /** CPU of the whole machine, 0-100, on the mean of the last readings. */
  cpuPct: number | null;
  /** The ladder asks self-started turns to slow down. */
  busy: boolean;
  /** Memory or temperature at their limit: no CPU left over makes room. */
  atLimit: string | null;
}

export interface TurnCeilingDeps {
  now?: () => number;
  /** Sessions with a turn open right now, a person's and a machine's alike. */
  activeSessions: () => Iterable<string>;
  /** 1-minute load divided by the cores, or null when not measured (never blocks). */
  loadPerCore: () => number | null;
  /** What the heat ladder last measured (`machine-heat.ts`). */
  heat?: () => HeatReading;
  /** Is a person waiting for what this session is about to do? */
  personWaits?: (sessionKey: string) => boolean;
  /** When each session got in line, on disk: the next server process counts from there. */
  lineMarks?: LineMarks;
  /** The session's chat was cut mid-work, and this turn picks it up. */
  resumesCut?: (sessionKey: string) => boolean;
  /** A session entered or left the line. */
  onQueued?: (sessionKey: string, queued: boolean) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface LineMarks {
  all(): [sessionKey: string, since: number][];
  put(sessionKey: string, since: number): void;
  delete(sessionKey: string): void;
}

export interface TurnCeiling {
  /** Resolves when the session's self-started turn may start. */
  admit(sessionKey: string): Promise<void>;
  /** Admits at once if it may, without ever queueing. */
  tryAdmit(sessionKey: string): boolean;
  /** A child of this session waited in line: the turn that hands it the result does not wait a second time. */
  credit(sessionKey: string): void;
  /** Uses the credit, if the session has one and holds no place already. */
  useCredit(sessionKey: string): void;
  /** The session's automatic turn is opening: the place it waited for is used up. */
  started(sessionKey: string): void;
  /** Why a new self-started turn would wait now, or null. */
  full(): string | null;
  /** The sessions in line, first one first. */
  queued(): string[];
  /** «Resume now»: this session stops waiting, whatever the ceiling says. */
  release(sessionKey: string): void;
  /** The session leaves the line without taking a place: its work went to another machine. */
  drop(sessionKey: string): void;
  /** Looks at the line again (a turn closed, the load moved). */
  pump(): void;
  stop(): void;
}

interface Waiter { sessionKey: string; person: boolean; resumes: boolean; since: number; resolve: () => void; promise: Promise<void> }

export function createTurnCeiling(deps: TurnCeilingDeps, config: TurnCeilingConfig): TurnCeiling {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); (t as { unref?: () => void }).unref?.(); return t; });
  const clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const line: Waiter[] = [];
  const reserved = new Map<string, number>();
  const credits = new Set<string>();
  /**
   * Sessions that already waited their turn and have not opened it yet: one that
   * finds its chat busy does not go to the back of the line.
   */
  const waited = new Map<string, number>();
  let wave: number[] = [];
  let lastStart: number | null = null;
  let lastResume: number | null = null;
  let timer: unknown = null;

  /** A disk that fails costs a wait its age, never a turn. */
  function marks<T>(act: (store: LineMarks) => T): T | undefined {
    try { return deps.lineMarks && act(deps.lineMarks); }
    catch (err) { console.warn("[turn-ceiling] the line's marks were not read or written:", err); return undefined; }
  }

  /**
   * The waits a previous process left, until their session asks again. A mark
   * far past `maxWaitMs` is a wait nobody took up: dropped.
   */
  const inherited = new Map<string, number>();
  for (const [sessionKey, since] of marks((m) => m.all()) ?? []) {
    if (now() - since > 3 * config.maxWaitMs) marks((m) => m.delete(sessionKey));
    else inherited.set(sessionKey, Math.min(since, now()));
  }

  /** Open turns plus admissions not open yet. */
  function takenPlaces(): Set<string> {
    const open = new Set(deps.activeSessions());
    const t = now();
    for (const [sk, at] of reserved) {
      // Seen open (counted by the ledger from now on) or never born: the place is given back.
      if (open.has(sk) || t - at > config.reservationMs) reserved.delete(sk);
    }
    for (const sk of reserved.keys()) open.add(sk);
    return open;
  }

  function full(): string | null {
    const n = takenPlaces().size;
    if (n === 0) return null;
    const heat = deps.heat?.();
    const load = deps.loadPerCore();
    const busy = heat?.busy ? "the computer is busy"
      : n >= config.maxActive ? `${n} turns already working`
        : load != null && load * 100 > config.loadCeilingPct ? `load ${load.toFixed(1)} per core` : null;
    if (!busy) return null;
    if (heat?.atLimit) return heat.atLimit;
    if (heat?.cpuPct != null && heat.cpuPct >= config.cpuFullPct) return `the CPU is ${heat.cpuPct.toFixed(0)}% busy`;
    if (n >= config.mostActive) return `${n} turns already working (ceiling ${config.mostActive})`;
    return lastStart != null && now() - lastStart < config.pauseMs ? `${busy}: one turn at a time` : null;
  }

  function waveRoom(): boolean {
    const t = now();
    wave = wave.filter((at) => t - at < config.waveMs);
    return wave.length < config.waveSize;
  }

  function grant(sessionKey: string): void {
    reserved.set(sessionKey, now());
    wave.push(now());
    lastStart = now();
  }

  /** A session already open or already admitted takes no new place. */
  const holdsPlace = (sessionKey: string): boolean => takenPlaces().has(sessionKey);

  /** Out of the line: what waited may start, and the chat stops saying it waits. */
  function leave(at: number): void {
    const [waiter] = line.splice(at, 1);
    waited.set(waiter!.sessionKey, now());
    deps.onQueued?.(waiter!.sessionKey, false);
    waiter!.resolve();
  }

  /** The cut chat that may start although the machine is full, or -1. */
  function earlyResume(): number {
    if (lastResume != null && now() - lastResume < config.resumeEveryMs) return -1;
    if (deps.heat?.()?.atLimit || takenPlaces().size >= config.resumeCeiling) return -1;
    return line.findIndex((w) => w.resumes && now() - w.since >= config.resumeWaitMs);
  }

  function pump(): void {
    // A chat already working (a person wrote in it) waits for nothing, wherever it stands: looked at
    // only at the head of the line, it said it was waiting while it worked.
    const working = takenPlaces();
    for (let at = line.length - 1; at >= 0; at--) {
      const { sessionKey } = line[at]!;
      if (!working.has(sessionKey)) continue;
      // A mark left behind comes back after a restart as a wait long overdue.
      marks((m) => m.delete(sessionKey));
      leave(at);
    }
    while (line.length > 0) {
      const overdue = now() - line[0]!.since >= config.maxWaitMs;
      // Over a full machine too, but one at a time: a long line all overdue would otherwise come back a group at a time.
      const paused = lastStart != null && now() - lastStart < config.pauseMs;
      if (!waveRoom()) break;
      let next: number;
      if (full() != null && (!overdue || paused)) {
        next = paused ? -1 : earlyResume();
        if (next < 0) break;
        lastResume = now();
      } else {
        // Overdue comes before a person waiting, or a line of those would hold it for ever.
        const person = line.findIndex((w) => w.person);
        next = overdue ? 0 : person >= 0 ? person : Math.max(0, line.findIndex((w) => w.resumes));
      }
      grant(line[next]!.sessionKey);
      leave(next);
    }
    arm();
  }

  function arm(): void {
    if (line.length === 0) {
      if (timer != null) { clearTimer(timer); timer = null; }
      return;
    }
    if (timer != null) return;
    timer = setTimer(() => { timer = null; pump(); }, config.pollMs);
  }

  function tryAdmit(sessionKey: string): boolean {
    if (holdsPlace(sessionKey)) return true;
    const releasedAt = waited.get(sessionKey);
    if (releasedAt != null && now() - releasedAt < config.maxWaitMs) {
      reserved.set(sessionKey, now());
      return true;
    }
    if (line.length > 0 || !waveRoom() || full() != null) return false;
    grant(sessionKey);
    return true;
  }

  return {
    tryAdmit,
    credit: (sessionKey) => { credits.add(sessionKey); },
    useCredit(sessionKey) {
      if (holdsPlace(sessionKey) || !credits.delete(sessionKey)) return;
      // Outside the group window: it takes over the place its child gave back.
      reserved.set(sessionKey, now());
    },
    started(sessionKey) {
      waited.delete(sessionKey);
      inherited.delete(sessionKey);
      marks((m) => m.delete(sessionKey));
    },
    admit(sessionKey) {
      const waiting = line.find((w) => w.sessionKey === sessionKey);
      if (waiting) return waiting.promise;
      if (tryAdmit(sessionKey)) return Promise.resolve();
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      const since = inherited.get(sessionKey) ?? now();
      inherited.delete(sessionKey);
      // By age, not by arrival: after a restart the sessions come back in any order.
      const later = line.findIndex((w) => w.since > since);
      line.splice(later < 0 ? line.length : later, 0, { sessionKey, person: deps.personWaits?.(sessionKey) ?? false, resumes: deps.resumesCut?.(sessionKey) ?? false, since, resolve, promise });
      marks((m) => m.put(sessionKey, since));
      deps.onQueued?.(sessionKey, true);
      arm();
      return promise;
    },
    full,
    release(sessionKey) {
      grant(sessionKey);
      waited.set(sessionKey, now());
      const at = line.findIndex((w) => w.sessionKey === sessionKey);
      if (at < 0) return;
      const [waiter] = line.splice(at, 1);
      deps.onQueued?.(sessionKey, false);
      waiter!.resolve();
      arm();
    },
    drop(sessionKey) {
      reserved.delete(sessionKey);
      waited.delete(sessionKey);
      const at = line.findIndex((w) => w.sessionKey === sessionKey);
      if (at < 0) return;
      const [waiter] = line.splice(at, 1);
      deps.onQueued?.(sessionKey, false);
      waiter!.resolve();
      arm();
    },
    queued: () => line.map((w) => w.sessionKey),
    pump,
    stop() {
      if (timer != null) { clearTimer(timer); timer = null; }
      line.length = 0;
      reserved.clear();
      credits.clear();
      waited.clear();
    },
  };
}

let shared: TurnCeiling | null = null;
/** How the person knows the computer the server runs on. */
export function machineNoun(platform: string = process.platform): "Mac" | "computer" {
  return platform === "darwin" ? "Mac" : "computer";
}

/** The server's ceiling, set once at boot. Null (tests, tools): nothing waits. */
export function sharedTurnCeiling(): TurnCeiling | null { return shared; }
/** A turn of this session waits its place: work to come, although no turn is open yet. */
export function turnInLine(sessionKey: string): boolean { return shared?.queued().includes(sessionKey) ?? false; }
/** Why a turn that starts by itself would wait on this machine right now, or null. */
export function machineFullReason(): string | null {
  if (!shared) return null;
  return shared.full() ?? (shared.queued().length ? "turns are already waiting for a place on this computer" : null);
}
export function setSharedTurnCeiling(ceiling: TurnCeiling | null): void { shared = ceiling; }
