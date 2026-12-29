/**
 * THE WAIT FOR A LOCAL FACT (card e502d020).
 *
 * A chat declares "wake me when this file appears, contains a text or changes,
 * or when this process or launchd job finishes, by this deadline". The server
 * looks on a short beat and wakes the chat ONCE, with the outcome. No model
 * turn runs while it waits.
 *
 * Same discipline as the pull request waits: the state lives in the table, so a
 * restart loses nothing, and the wake is keyed by the wait id so a repeat is
 * harmless. Unlike them, a wake is not awaited by the round: it lasts as long
 * as the turn it opens, and the other waits are looked at meanwhile.
 */
import type { Database } from "bun:sqlite";
import { wakeStored } from "../mail/waits/wake-batch";
import { baselineOf, look, systemProbes, type LocalKind, type LocalProbes, type LocalSubject } from "./probe";

export interface LocalWait extends LocalSubject {
  id: string;
  sessionKey: string;
  expiresAt: string;
  createdAt: string;
  state: "open" | "matched" | "expired" | "cancelled";
  wakeText: string | null;
  wakeState: "none" | "pending" | "delivered" | "dropped";
  lastSeen: string | null;
}

export interface NewLocalWait {
  sessionKey: string;
  path?: string;
  pid?: number;
  launchdLabel?: string;
  contains?: string;
  changed?: boolean;
  expiresAt?: string;
  /** The deadline as minutes from now, when `expiresAt` is not given. */
  expiresInMinutes?: number;
}

export class LocalWaitRefused extends Error {}

export interface LocalWaitsOptions {
  db: Database;
  wakeChat: (target: { id: string; ownerId: string; wakeText: string | null }) => Promise<"done" | "retry" | "gone">;
  chatOpen: (sessionKey: string) => boolean;
  probes?: LocalProbes;
  now?: () => Date;
  newId?: () => string;
  onChanged?: (waitId: string) => void;
  beatMs?: number;
}

const MAX_WAIT_MS = 30 * 24 * 3_600_000;
const MAX_TEXT = 500;
const LABEL = /^[A-Za-z0-9._@-]{1,200}$/;

interface Row {
  id: string; session_key: string; kind: LocalKind; target: string; contains_text: string | null; on_change: number; baseline: string | null;
  expires_at: string; created_at: string; state: LocalWait["state"]; wake_text: string | null; wake_state: LocalWait["wakeState"]; last_seen: string | null;
}
const toWait = (r: Row): LocalWait => ({
  id: r.id, sessionKey: r.session_key, kind: r.kind, target: r.target, contains: r.contains_text, onChange: r.on_change === 1, baseline: r.baseline,
  expiresAt: r.expires_at, createdAt: r.created_at, state: r.state, wakeText: r.wake_text, wakeState: r.wake_state, lastSeen: r.last_seen,
});

/** The wait in words, for the wake and the logs. */
export function subjectText(w: Pick<LocalWait, "kind" | "target" | "contains" | "onChange">): string {
  if (w.kind === "pid") return `process ${w.target} to finish`;
  if (w.kind === "launchd") return `launchd job ${w.target} to finish`;
  if (w.contains !== null) return `file ${w.target} to contain «${w.contains}»`;
  return `file ${w.target} to ${w.onChange ? "change" : "exist"}`;
}

/** What a chat's local waits still owe it, for the goal loop (the shape `prWaitState` has). */
export function localWaitState(db: Database, sessionKey: string, now: Date): "running" | "wake-queued" | "none" {
  try {
    if (db.query("SELECT 1 FROM local_waits WHERE session_key = ? AND state = 'open' AND expires_at > ?").get(sessionKey, now.toISOString())) return "running";
    const owed = db.query("SELECT id FROM local_waits WHERE session_key = ? AND wake_state = 'pending'").all(sessionKey) as Array<{ id: string }>;
    return owed.some((w) => !wakeStored(db, sessionKey, w.id)) ? "wake-queued" : "none";
  } catch { return "none"; }
}

function subjectOf(input: NewLocalWait): Omit<LocalSubject, "baseline"> {
  const given = [input.path, input.pid, input.launchdLabel].filter((v) => v !== undefined);
  if (given.length !== 1) throw new LocalWaitRefused("give exactly one of 'path', 'pid' or 'launchd_label'");
  const contains = input.contains ?? null;
  const onChange = input.changed === true;
  if (input.path === undefined && (contains !== null || onChange)) throw new LocalWaitRefused("'contains' and 'changed' go with 'path'");
  if (contains !== null && onChange) throw new LocalWaitRefused("give 'contains' or 'changed', not both");
  if (contains !== null && (!contains || contains.length > MAX_TEXT)) throw new LocalWaitRefused(`'contains' is 1 to ${MAX_TEXT} characters`);
  if (input.path !== undefined) {
    if (!input.path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(input.path)) throw new LocalWaitRefused("'path' must be absolute");
    if (input.path.includes("\0")) throw new LocalWaitRefused("'path' is not a valid path");
    return { kind: "file", target: input.path, contains, onChange };
  }
  if (input.pid !== undefined) {
    if (!Number.isInteger(input.pid) || input.pid <= 1) throw new LocalWaitRefused("'pid' must be a process id");
    return { kind: "pid", target: String(input.pid), contains, onChange };
  }
  if (!LABEL.test(input.launchdLabel!)) throw new LocalWaitRefused("'launchd_label' is not a launchd label");
  return { kind: "launchd", target: input.launchdLabel!, contains, onChange };
}

export function createLocalWaits(options: LocalWaitsOptions) {
  const { db } = options;
  const probes = options.probes ?? systemProbes;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const changed = (id: string) => { try { options.onChanged?.(id); } catch (e) { console.warn("[local-wait] change listener failed:", e); } };
  const get = (id: string): LocalWait | null => { const r = db.query("SELECT * FROM local_waits WHERE id = ?").get(id) as Row | null; return r ? toWait(r) : null; };

  /** `happened` set: the event is already there, so the wait is born closed and no wake follows. */
  async function create(input: NewLocalWait): Promise<{ wait: LocalWait; happened: string | null }> {
    const deadlineMs = input.expiresAt !== undefined ? Date.parse(input.expiresAt) : now().getTime() + (input.expiresInMinutes ?? NaN) * 60_000;
    if (!Number.isFinite(deadlineMs)) throw new LocalWaitRefused("a deadline is required (a valid time)");
    if (deadlineMs <= now().getTime()) throw new LocalWaitRefused("the deadline is already past");
    if (deadlineMs - now().getTime() > MAX_WAIT_MS) throw new LocalWaitRefused("the deadline is at most 30 days away");
    const bare = subjectOf(input);
    let baseline: string | null;
    try { baseline = await baselineOf({ ...bare, baseline: null }, probes); }
    catch (e) { throw new LocalWaitRefused(e instanceof Error ? e.message : String(e)); }
    const first = await look({ ...bare, baseline }, probes);
    const id = newId();
    db.query("INSERT INTO local_waits (id, session_key, kind, target, contains_text, on_change, baseline, expires_at, state, last_seen, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, input.sessionKey, bare.kind, bare.target, bare.contains, bare.onChange ? 1 : 0, baseline, new Date(deadlineMs).toISOString(),
        first.happened ? "matched" : "open", first.seen, now().toISOString());
    changed(id);
    return { wait: get(id)!, happened: first.happened };
  }

  /** An open wait, or a fired one whose message is not in the chat yet: neither wakes anybody. */
  function cancel(id: string): boolean {
    let r = db.query("UPDATE local_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'").run(id);
    const fired = r.changes > 0 ? null : get(id);
    if (fired?.wakeState === "pending" && !wakeStored(db, fired.sessionKey, id)) {
      r = db.query("UPDATE local_waits SET wake_state = 'dropped' WHERE id = ? AND wake_state = 'pending'").run(id);
    }
    if (r.changes > 0) changed(id);
    return r.changes > 0;
  }

  /** The open waits, oldest first: what the screens show. */
  function open(sessionKey?: string): LocalWait[] {
    const rows = sessionKey === undefined
      ? db.query("SELECT * FROM local_waits WHERE state = 'open' ORDER BY created_at").all()
      : db.query("SELECT * FROM local_waits WHERE state = 'open' AND session_key = ? ORDER BY created_at").all(sessionKey);
    return (rows as Row[]).map(toWait);
  }

  function close(id: string, state: "matched" | "expired", text: string): boolean {
    const r = db.query("UPDATE local_waits SET state = ?, wake_text = ?, wake_state = 'pending' WHERE id = ? AND state = 'open'").run(state, text, id);
    if (r.changes > 0) changed(id);
    return r.changes > 0;
  }

  const delivering = new Map<string, Promise<void>>();
  function deliver(w: LocalWait): void {
    if (delivering.has(w.id)) return;
    const run = (async () => {
      let verdict: "done" | "retry" | "gone";
      try { verdict = await options.wakeChat({ id: w.id, ownerId: w.sessionKey, wakeText: w.wakeText }); }
      catch (e) { console.warn(`[local-wait] wake of ${w.id} failed:`, e); return; }
      if (verdict === "retry") return;
      db.query("UPDATE local_waits SET wake_state = ? WHERE id = ? AND wake_state = 'pending'").run(verdict === "done" ? "delivered" : "dropped", w.id);
      changed(w.id);
    })().catch((e) => console.warn(`[local-wait] marking the wake of ${w.id} failed:`, e)).finally(() => delivering.delete(w.id));
    delivering.set(w.id, run);
  }

  /** One round: look at every open wait, close the ones that happened or ran out of time, start the wakes owed. */
  async function sweep(): Promise<void> {
    for (const w of open()) {
      if (!options.chatOpen(w.sessionKey)) { cancel(w.id); continue; }
      const seen = await look(w, probes);
      if (seen.seen !== w.lastSeen) db.query("UPDATE local_waits SET last_seen = ? WHERE id = ?").run(seen.seen, w.id);
      if (seen.happened) {
        close(w.id, "matched", `The wait for ${subjectText(w)} is over: ${seen.happened} (wait ${w.id}). You decide what to do now.`);
      } else if (Date.parse(w.expiresAt) <= now().getTime()) {
        close(w.id, "expired", `The wait for ${subjectText(w)} reached its deadline without the event (wait ${w.id}). Last state seen: ${seen.seen}. You decide what to do now.`);
      }
    }
    for (const r of db.query("SELECT * FROM local_waits WHERE wake_state = 'pending'").all() as Row[]) deliver(toWait(r));
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  return {
    create, cancel, sweep, get, open,
    /** The wakes started by the rounds so far have ended. */
    idle: async (): Promise<void> => { await Promise.all(delivering.values()); },
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void sweep().catch((e) => console.warn("[local-wait] round failed:", e)).finally(() => { running = false; });
      }, options.beatMs ?? 2_000);
      timer.unref?.();
    },
    stop(): void { if (timer) clearInterval(timer); timer = null; },
  };
}

export type LocalWaits = ReturnType<typeof createLocalWaits>;
