/**
 * The CI quarantine's rules, pure: what enters, what leaves, what alarms. The CLI and the story are
 * in scripts/ci-quarantine.ts; the board reads the same state through server/services/main-ci-watch.ts.
 */
export const RELEASE_AFTER_GREENS = 5;
export const MAX_ENTRIES = 10;
export const MAX_AGE_DAYS = 14;

/**
 * Only proven instability on main enters (never a PR's red):
 *   flaky         red, then green on a retry of the SAME main sha;
 *   intermittent  red on a main sha whose diff does not reach it, green on a later main sha, red again.
 */
export type Cause = "flaky" | "intermittent";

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
  /** Who repairs it: the last author of the file, else the CODEOWNERS owner, else null. */
  owner?: string | null;
}

/** A main red not yet proven intermittent: it enters only if it goes green and then red again. */
export interface Suspect { id: string; sha: string; since: string; log: string; greenAfter: boolean }

export interface State {
  entries: Entry[];
  /** The last releases, newest first: the history a person reads to see the loop closing. */
  released: Array<{ id: string; at: string; greens: number }>;
  suspects: Suspect[];
}

export const emptyState = (): State => ({ entries: [], released: [], suspects: [] });

/** Parse, don't trust: an unreadable state is an empty one (nothing quarantined = the strict gate). */
export function parseState(text: string | null): State {
  if (!text) return emptyState();
  try {
    const raw = JSON.parse(text) as Partial<State>;
    const entries = Array.isArray(raw.entries) ? raw.entries.filter((e): e is Entry => typeof e?.id === "string" && typeof e?.since === "string") : [];
    const suspects = Array.isArray(raw.suspects) ? raw.suspects.filter((x): x is Suspect => typeof x?.id === "string") : [];
    return { entries, released: Array.isArray(raw.released) ? raw.released.slice(0, 50) : [], suspects };
  } catch {
    return emptyState();
  }
}

/**
 * The cap: what must reach a person, in words. Empty = the quarantine is healthy. Non-empty turns the
 * main gate red (`ci-quarantine.ts alarms` exits 1): a cap that only opens a card is ignored.
 */
export function alarms(state: State, now: Date): string[] {
  const out: string[] = [];
  if (state.entries.length > MAX_ENTRIES) out.push(`${state.entries.length} file in quarantena (tetto ${MAX_ENTRIES}): la CI sta nascondendo troppi rossi`);
  for (const e of state.entries) {
    const days = Math.floor((now.getTime() - Date.parse(e.since)) / 86_400_000);
    if (days > MAX_AGE_DAYS) out.push(`${e.id} è in quarantena da ${days} giorni (tetto ${MAX_AGE_DAYS}): va riparato o tolto`); // allow-italian: alarm text of a board card, read by the owner, not app UI
  }
  return out;
}
