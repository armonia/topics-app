/**
 * THE RECEIVING ROUND OF THE SERVER (rule P2).
 *
 * Not a job of the scheduled-jobs engine: a round of the server, one mailbox
 * at a time, under a lease kept in SQLite so two servers on the same file never
 * read the same mailbox together: the lease outlasts the longest round, and the
 * commit refuses a round whose lease another server took over. Per mailbox and per round: ONE `list` call
 * (30 s at most), then one transaction (`commitRound`). Nothing of the state
 * lives in memory, so a restart loses nothing.
 *
 * Bells: a mailbox whose adapter can `watch` has a long process the core keeps alive (started again with a growing
 * wait when it dies). Each `{"changed":true}` line brings that mailbox's round forward: one in flight and one queued
 * at most. The 60 s round stays as the net, so a lost bell costs a minute, never a message.
 *
 * Cadence: 60 s, 15 s for a mailbox with a wait that expires within 30 minutes.
 * Health: three failures in a row, or no good read for 10 minutes while a wait
 * is open, raise ONE alert to the owner (the engine's own alert door keeps it
 * to one per scope and day).
 */
import type { Database } from "bun:sqlite";
import { AdapterError, LIST_LIMIT, LIST_TIMEOUT_MS, type ListAdapter, type WatchSource } from "../../../scripts/mail-adapters/lib/contract";
import { isOwnAddress, isReadable, type Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import { commitRound, readState, recordBell, recordFailure, releaseLease, takeLease, type StoredMessage } from "./store";

export const CADENCE_MS = 60_000;
export const FAST_CADENCE_MS = 15_000;
export const FAST_WINDOW_MS = 30 * 60_000;
export const STALE_AFTER_MS = 10 * 60_000;
export const FAILURES_BEFORE_ALERT = 3;
// Longer than the longest round: two list calls (an expired cursor asks again), each up to its time limit plus the
// pipe and kill grace of the spawn, plus the commit. The commit also checks the lease is still its own (`leaseOwner`).
const LEASE_TTL_MS = 2 * (LIST_TIMEOUT_MS + 5_000) + 20_000;
const BEAT_MS = 5_000;
export const RESTART_MIN_MS = 1_000;
export const RESTART_MAX_MS = 5 * 60_000;
// A watcher that stayed up this long was healthy: its next wait starts from the minimum again.
const HEALTHY_RUN_MS = 60_000;

export interface InboxAlert { subject: string; scope: string; title: string; body: string }

export interface InboxOptions {
  db: Database;
  /** Read at every round: the person edits the list while the app runs. */
  mailboxes: () => Mailbox[];
  adapterFor: (box: Mailbox) => ListAdapter;
  now?: () => Date;
  /** The `watch` of a mailbox, for the ones whose adapter can. Absent = no watcher is ever started. */
  watchFor?: (box: Mailbox) => WatchSource;
  /** Waits between two starts of a dying watcher. Tests pass an instant one. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Who holds the lease. One per server process. */
  owner?: string;
  /** Raised to the owner; production: the engine's owner alert. */
  alert: (alert: InboxAlert) => void;
  /** Hook of the waits track: sees the new rows inside the transaction. */
  onStored?: (box: Mailbox, fresh: StoredMessage[]) => void;
  /** Hook of the waits track: when the first open wait of the mailbox expires, or null. */
  nextWaitExpiry?: (mailbox: string) => Date | null;
  /** Hook of the waits track: how many waits are open on the mailbox. */
  openWaits?: (mailbox: string) => number;
}

export type RoundOutcome = "read" | "failed" | "not_due" | "busy" | "skipped";

export function createInbox(options: InboxOptions) {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const owner = options.owner ?? `inbox-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const more = new Set<string>();

  function intervalFor(box: Mailbox): number {
    const expiry = options.nextWaitExpiry?.(box.name) ?? null;
    return expiry && expiry.getTime() - now().getTime() <= FAST_WINDOW_MS ? FAST_CADENCE_MS : CADENCE_MS;
  }

  function isDue(box: Mailbox): boolean {
    if (more.has(box.name)) return true;
    const tried = readState(db, box.name).lastTryAt;
    return !tried || now().getTime() - Date.parse(tried) >= intervalFor(box);
  }

  /** One round of one mailbox. Never throws: a failure is written on the mailbox's state. */
  async function readMailbox(box: Mailbox, force = false): Promise<RoundOutcome> {
    if (!isReadable(box)) return "skipped";
    if (!force && !isDue(box)) return "not_due";
    if (!takeLease(db, box.name, owner, now(), LEASE_TTL_MS)) return "busy";
    try {
      const state = readState(db, box.name);
      const sinceMs = now().getTime() - box.windowHours * 3_600_000;
      const list = options.adapterFor(box);
      let response = await list({ cursor: state.cursor, sinceMs, limit: LIST_LIMIT });
      // A cursor the provider forgot is never read as "from now": the last window is read again, and the unique key drops what is already in.
      if (response.expired) response = await list({ cursor: null, sinceMs, limit: LIST_LIMIT });
      if (response.expired) throw new AdapterError("the adapter still reports an expired cursor with no cursor");
      commitRound(db, {
        mailbox: box.name, messages: response.messages, cursor: response.cursor ?? state.cursor, now: now(), leaseOwner: owner,
        isOwn: (from) => isOwnAddress(box, from),
        onStored: (fresh) => options.onStored?.(box, fresh),
      });
      if (response.more) more.add(box.name); else more.delete(box.name);
      return "read";
    } catch (error) {
      more.delete(box.name);
      recordFailure(db, box.name, error instanceof Error ? error.message : String(error), now());
      return "failed";
    } finally {
      releaseLease(db, box.name, owner);
    }
  }

  function checkHealth(box: Mailbox): void {
    const state = readState(db, box.name);
    const subject = `mail:${box.name}`;
    if (state.failures >= FAILURES_BEFORE_ALERT) {
      options.alert({
        subject, scope: `mail-inbox:${box.name}:failing`,
        title: `Mail "${box.name}" cannot be read`,
        body: `${state.failures} reads in a row failed: ${state.lastError ?? "no detail"}.`,
      });
    }
    const waiting = options.openWaits?.(box.name) ?? 0;
    if (waiting > 0 && state.lastOkAt && now().getTime() - Date.parse(state.lastOkAt) > STALE_AFTER_MS) {
      options.alert({
        subject, scope: `mail-inbox:${box.name}:stale`,
        title: `Mail "${box.name}" is not up to date`,
        body: `${waiting} wait(s) are open and the last good read was at ${state.lastOkAt}.`,
      });
    }
  }

  /** One beat: every readable mailbox that is due, one after the other. */
  async function tick(): Promise<Record<string, RoundOutcome>> {
    const outcomes: Record<string, RoundOutcome> = {};
    syncWatchers();
    for (const box of options.mailboxes()) {
      outcomes[box.name] = await readMailbox(box);
      if (outcomes[box.name] !== "skipped") checkHealth(box);
    }
    return outcomes;
  }

  // Bells: at most one early round in flight per mailbox and one queued behind it.
  const early = new Map<string, { queued: boolean }>();
  async function ring(box: Mailbox): Promise<void> {
    try { recordBell(db, box.name, now()); } catch (error) { console.warn("[mail] bell not recorded:", error); }
    const flight = early.get(box.name);
    if (flight) { flight.queued = true; return; }
    const mine = { queued: false };
    early.set(box.name, mine);
    try {
      do {
        mine.queued = false;
        const current = options.mailboxes().find((item) => item.name === box.name) ?? box;
        const outcome = await readMailbox(current, true);
        if (outcome === "busy") break; // another server holds the round: it reads what the bell announced
      } while (mine.queued);
    } finally { early.delete(box.name); }
  }

  const sleep = options.sleep ?? ((ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  }));
  const watchers = new Map<string, { stop: AbortController; argv: string }>();
  async function supervise(box: Mailbox, signal: AbortSignal): Promise<void> {
    let wait = RESTART_MIN_MS;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try { await options.watchFor!(box)(() => { void ring(box); }, signal); } catch (error) { console.warn(`[mail] watch of ${box.name} failed:`, error instanceof Error ? error.message : error); }
      if (signal.aborted) return;
      if (Date.now() - startedAt >= HEALTHY_RUN_MS) wait = RESTART_MIN_MS;
      await sleep(wait, signal);
      wait = Math.min(wait * 2, RESTART_MAX_MS);
    }
  }
  /** Starts a watcher for every readable mailbox that can, stops the ones that no longer should: the list is edited while the app runs. */
  function syncWatchers(): void {
    if (!options.watchFor) return;
    const wanted = new Map(options.mailboxes().filter((box) => isReadable(box) && box.adapter?.canWatch).map((box) => [box.name, box]));
    for (const [name, running] of watchers) {
      const box = wanted.get(name);
      if (!box || JSON.stringify(box.adapter) !== running.argv) { running.stop.abort(); watchers.delete(name); }
    }
    for (const [name, box] of wanted) {
      if (watchers.has(name)) continue;
      const stop = new AbortController();
      watchers.set(name, { stop, argv: JSON.stringify(box.adapter) });
      void supervise(box, stop.signal);
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  return {
    tick,
    readMailbox,
    syncWatchers,
    /** Brings a mailbox's round forward, as a bell does. */
    ring,
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void tick().catch((error) => console.warn("[mail] inbox beat failed:", error)).finally(() => { running = false; });
      }, BEAT_MS);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
      for (const running of watchers.values()) running.stop.abort();
      watchers.clear();
    },
  };
}

