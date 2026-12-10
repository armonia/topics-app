/**
 * The CI quarantine's rules, pure: what enters, what leaves, what alarms. The CLI and the story are
 * in scripts/ci-quarantine.ts; the board reads the same state through server/services/main-ci-watch.ts.
 */
export const RELEASE_AFTER_GREENS = 10;
export const MAX_ENTRIES = 10;
export const MAX_AGE_DAYS = 14;
/** Where the runner finds the state and where it writes what it saw (set by ci.yml). */
export const QUARANTINE_FILE_ENV = "TOPICS_QUARANTINE_FILE";
export const QUARANTINE_EVENTS_ENV = "TOPICS_QUARANTINE_EVENTS_OUT";
/** The diff base the runner judges reachability against (PR base, or the first parent on main). */
export const QUARANTINE_BASE_ENV = "TOPICS_QUARANTINE_BASE";

export type Cause = "flaky" | "unreached";

export interface Entry {
  /** A test file path, or `gate:<name>` for a non-test gate. */
  id: string;
  cause: Cause;
  /** ISO date it entered. */
  since: string;
  sha: string;
  run: string | null;
  /** The failing output, trimmed: what the card shows. */
  log: string;
  /** Green push runs of main in a row since it entered (or since its last red). */
  greens: number;
}

export interface State {
  entries: Entry[];
  /** The last releases, newest first: the history a person reads to see the loop closing. */
  released: Array<{ id: string; at: string; greens: number }>;
}

/** What one run saw about one id. `pass`/`fail` are about ids already quarantined. */
export type Event =
  | { id: string; kind: "quarantine"; cause: Cause; log: string }
  | { id: string; kind: "pass" }
  | { id: string; kind: "fail"; log: string };

export const emptyState = (): State => ({ entries: [], released: [] });

/** Parse, don't trust: an unreadable state is an empty one (nothing quarantined = the strict gate). */
export function parseState(text: string | null): State {
  if (!text) return emptyState();
  try {
    const raw = JSON.parse(text) as Partial<State>;
    const entries = Array.isArray(raw.entries) ? raw.entries.filter((e): e is Entry => typeof e?.id === "string" && typeof e?.since === "string") : [];
    return { entries, released: Array.isArray(raw.released) ? raw.released.slice(0, 50) : [] };
  } catch {
    return emptyState();
  }
}

export const quarantinedIds = (s: State): Set<string> => new Set(s.entries.map((e) => e.id));

const LOG_MAX = 4000;
export const trimLog = (log: string): string => (log.length > LOG_MAX ? `…${log.slice(-LOG_MAX)}` : log);

/**
 * The next state. Greens count only on main (`onMain`): a PR run is a prefix of the suite and its
 * green says less. A red resets the count anywhere: a test still red is not healed.
 */
export function applyEvents(state: State, events: Event[], ctx: { sha: string; run: string | null; now: Date; onMain: boolean }): State {
  const entries = new Map(state.entries.map((e) => [e.id, { ...e }]));
  const released = [...state.released];
  for (const ev of events) {
    const cur = entries.get(ev.id);
    if (ev.kind === "quarantine") {
      if (!cur) entries.set(ev.id, { id: ev.id, cause: ev.cause, since: ctx.now.toISOString(), sha: ctx.sha, run: ctx.run, log: trimLog(ev.log), greens: 0 });
      else cur.greens = 0;
    } else if (!cur) {
      continue;
    } else if (ev.kind === "fail") {
      cur.greens = 0;
      cur.log = trimLog(ev.log);
    } else if (ctx.onMain) {
      cur.greens += 1;
      if (cur.greens >= RELEASE_AFTER_GREENS) {
        entries.delete(ev.id);
        released.unshift({ id: ev.id, at: ctx.now.toISOString(), greens: cur.greens });
      }
    }
  }
  return { entries: [...entries.values()].sort((a, b) => a.id.localeCompare(b.id)), released: released.slice(0, 50) };
}

/** The cap: what must reach a person, in words. Empty = the quarantine is healthy. */
export function alarms(state: State, now: Date): string[] {
  const out: string[] = [];
  if (state.entries.length > MAX_ENTRIES) out.push(`${state.entries.length} file in quarantena (tetto ${MAX_ENTRIES}): la CI sta nascondendo troppi rossi`);
  for (const e of state.entries) {
    const days = Math.floor((now.getTime() - Date.parse(e.since)) / 86_400_000);
    if (days > MAX_AGE_DAYS) out.push(`${e.id} è in quarantena da ${days} giorni (tetto ${MAX_AGE_DAYS}): va riparato o tolto`);
  }
  return out;
}

/** One red file of this run, as the runner saw it. */
export interface RedFile { file: string; output: string; rerunPassed: boolean }

/**
 * The verdict on the red files of a run. A red blocks unless its file is quarantined already or
 * becomes so now: green on the rerun of the same sha (flaky) or not reached by the diff. A file the
 * diff touches directly is never quarantined here: its author is changing it, the red is theirs.
 */
export function judgeReds(reds: RedFile[], state: State, reached: ((file: string) => boolean) | null, touched: Set<string>): { blocking: string[]; events: Event[] } {
  const known = quarantinedIds(state);
  const blocking: string[] = [];
  const events: Event[] = [];
  for (const r of reds) {
    // Red at least once on this sha: still not healed, even if the rerun passed.
    if (known.has(r.file)) { events.push({ id: r.file, kind: "fail", log: r.output }); continue; }
    if (touched.has(r.file)) { blocking.push(r.file); continue; }
    const cause: Cause | null = r.rerunPassed ? "flaky" : reached && !reached(r.file) ? "unreached" : null;
    if (cause) events.push({ id: r.file, kind: "quarantine", cause, log: r.output });
    else blocking.push(r.file);
  }
  return { blocking, events };
}

