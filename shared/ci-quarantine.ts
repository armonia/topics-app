/**
 * The CI quarantine's rules, pure: what enters, what leaves, what alarms. The CLI and the story are
 * in scripts/ci-quarantine.ts; the board reads the same state through server/services/main-ci-watch.ts.
 */
export const RELEASE_AFTER_GREENS = 10;
export const MAX_ENTRIES = 10;
export const MAX_AGE_DAYS = 14;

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
