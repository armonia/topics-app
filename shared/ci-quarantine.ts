/**
 * The CI quarantine's rules, pure: what enters, what leaves, what alarms. The CLI and the story are
 * in scripts/ci-quarantine.ts; the board reads the same state through server/services/main-ci-watch.ts.
 */
export const RELEASE_AFTER_GREENS = 5;
export const MAX_ENTRIES = 10;
export const MAX_AGE_DAYS = 14;
/** How long a queue red may hold a pull request, or stand without its repair, before somebody is told. */
export const MAX_HOLD_HOURS = 6;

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

/** A failed test of one merge group run, with the job that ran it. */
export interface QueueSighting { test: string; job: string; runner: string; runnerKind: RunnerKind; log: string }

export type RunnerKind = "github-hosted" | "self-hosted" | "pc";

/** One merge group run as the learner read it (`scripts/ci-quarantine-queue.ts`). */
export interface QueueRun {
  /** The workflow run id. */
  id: string;
  pr: number;
  at: string;
  url: string;
  green: boolean;
  /** Pull requests in the group's tree: its own and the ones stacked below it. */
  members: number[];
  /** Commits of those pull requests: two branches stacked on each other share some. */
  commits: string[];
  reds: QueueSighting[];
  /** Red tests the diff of some member reaches: their red is evidence of nothing. */
  reached: string[];
  /** Red tests the diff of this pull request reaches: its red blocks it, as always. */
  own: string[];
  /** Jobs that failed at a step of the code and name no test (a typecheck, a budget): no known red explains them. */
  unnamed?: string[];
}

/** Two groups are independent evidence when they share no pull request and no commit. */
export const independent = (a: QueueRun, b: QueueRun): boolean =>
  !a.members.some((pr) => b.members.includes(pr)) && !a.commits.some((c) => b.commits.includes(c));

/** The red came back after `after` (the close of its repair card): two independent clean groups showed it again. */
export function queueRedReturned(state: State, test: string, after: string): boolean {
  const clean = (state.queueRuns ?? []).filter((r) => Date.parse(r.at) > Date.parse(after) && !r.reached?.includes(test) && r.reds.some((x) => x.test === test));
  return clean.some((r, i) => clean.slice(0, i).some((o) => independent(o, r)));
}

/**
 * A test red in the merge queue on two independent pull requests. It is NOT an `Entry`: nothing
 * retries or spares it, it stays red. It opens one repair card and holds the pull requests it threw out.
 */
export interface QueueRed {
  id: string;
  since: string;
  url: string;
  log: string;
  /** Pull requests whose group went red on it. */
  prs: number[];
  runners: string[];
  /** Set when every red seen ran on one kind of runner. */
  onlyOn: RunnerKind | null;
  /** First commit on main since `since` that changes what the test reaches: a possible repair. */
  changedAt?: string;
}

export interface State {
  queue?: QueueRed[];
  queueRuns?: QueueRun[];
  /** Queue reds that went away, newest first: a pull request they held can go back in. */
  queueCured?: Array<{ id: string; since: string; at: string }>;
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
    const state: State = { entries, released: Array.isArray(raw.released) ? raw.released.slice(0, 50) : [], suspects };
    if (Array.isArray(raw.queue)) state.queue = raw.queue.filter((q) => typeof q?.id === "string" && typeof q?.since === "string");
    if (Array.isArray(raw.queueRuns)) state.queueRuns = raw.queueRuns.filter((r) => typeof r?.id === "string" && Array.isArray(r?.reds) && Array.isArray(r?.members));
    if (Array.isArray(raw.queueCured)) state.queueCured = raw.queueCured.filter((c) => typeof c?.id === "string" && typeof c?.at === "string");
    return state;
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

/**
 * The queue reds standing longer than the hold cap. NOT part of `alarms`: that one turns the main gate red,
 * and a red main would stop the very repair. The board opens a card for each.
 */
export function queueAlarms(state: State, now: Date): Array<{ id: string; since: string; text: string }> {
  return (state.queue ?? []).flatMap((q) => {
    const hours = Math.floor((now.getTime() - Date.parse(q.since)) / 3_600_000);
    if (!(hours >= MAX_HOLD_HOURS)) return [];
    return [{ id: q.id, since: q.since, text: `${q.id} è rosso nella merge queue da ${hours} ore (tetto ${MAX_HOLD_HOURS}) e la cura non è su main` }]; // allow-italian: alarm text of a board card, read by the owner, not app UI
  });
}
