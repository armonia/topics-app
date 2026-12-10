/**
 * The CI-only half of the quarantine: what the runner (scripts/test-unit-shards.ts) and the CLI
 * (scripts/ci-quarantine.ts) need and the server never calls. Kept out of shared/ so production
 * ships only the rules the board reads.
 */
import { RELEASE_AFTER_GREENS, type Cause, type State, type Suspect } from "../shared/ci-quarantine.ts";

/** What one run saw. `pass`/`fail` are about ids quarantined or suspect; `suspect` is a main red not yet proven. */
export type Event =
  | { id: string; kind: "quarantine"; cause: Cause; log: string }
  | { id: string; kind: "suspect"; log: string }
  | { id: string; kind: "pass" }
  | { id: string; kind: "fail"; log: string };

/** How many times a red file runs in all (the first run plus the retries). */
export const MAX_ATTEMPTS = 3;

/** Where the runner finds the state and where it writes what it saw (set by ci.yml). */
export const QUARANTINE_FILE_ENV = "TOPICS_QUARANTINE_FILE";
export const QUARANTINE_EVENTS_ENV = "TOPICS_QUARANTINE_EVENTS_OUT";
/** The diff base the runner judges reachability against (PR base, or the first parent on main). */
export const QUARANTINE_BASE_ENV = "TOPICS_QUARANTINE_BASE";
/** "1" on a run of main (push or the daily run): the only runs whose reds can prove instability. */
export const QUARANTINE_MAIN_ENV = "TOPICS_QUARANTINE_MAIN";

export const quarantinedIds = (s: State): Set<string> => new Set(s.entries.map((e) => e.id));
/** The ids whose greens the runner reports: quarantined ones and main suspects. */
export const watchedIds = (s: State): Set<string> => new Set([...s.entries.map((e) => e.id), ...s.suspects.map((x) => x.id)]);

const LOG_MAX = 4000;
export const trimLog = (log: string): string => (log.length > LOG_MAX ? `…${log.slice(-LOG_MAX)}` : log);

export interface UpdateCtx { sha: string; run: string | null; now: Date; onMain: boolean; ownerOf?: (id: string) => string | null }

/**
 * The next state. Only main writes it: a PR run changes nothing (no entry from a PR's red, no green
 * counted from a prefix of the suite). A red resets the greens; RELEASE_AFTER_GREENS in a row release.
 */
export function applyEvents(state: State, events: Event[], ctx: UpdateCtx): State {
  if (!ctx.onMain) return state;
  const entries = new Map(state.entries.map((e) => [e.id, { ...e }]));
  const suspects = new Map<string, Suspect>(state.suspects.map((x) => [x.id, { ...x }]));
  const released = [...state.released];
  const enter = (id: string, cause: Cause, log: string): void => {
    suspects.delete(id);
    entries.set(id, { id, cause, since: ctx.now.toISOString(), sha: ctx.sha, run: ctx.run, log: trimLog(log), greens: 0, owner: ctx.ownerOf?.(id) ?? null });
  };
  for (const ev of events) {
    const cur = entries.get(ev.id);
    const sus = suspects.get(ev.id);
    if (ev.kind === "quarantine") {
      if (!cur) enter(ev.id, ev.cause, ev.log);
      else cur.greens = 0;
    } else if (ev.kind === "suspect") {
      if (cur) { cur.greens = 0; cur.log = trimLog(ev.log); }
      // Red, green on a later main sha, red again: intermittent across shas.
      else if (sus?.greenAfter) enter(ev.id, "intermittent", ev.log);
      else if (!sus) suspects.set(ev.id, { id: ev.id, sha: ctx.sha, since: ctx.now.toISOString(), log: trimLog(ev.log), greenAfter: false });
    } else if (ev.kind === "fail") {
      if (cur) { cur.greens = 0; cur.log = trimLog(ev.log); }
    } else if (cur) {
      cur.greens += 1;
      if (cur.greens >= RELEASE_AFTER_GREENS) {
        entries.delete(ev.id);
        released.unshift({ id: ev.id, at: ctx.now.toISOString(), greens: cur.greens });
      }
    } else if (sus) {
      sus.greenAfter = true;
    }
  }
  const byId = <T extends { id: string }>(m: Map<string, T>): T[] => [...m.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { entries: byId(entries), released: released.slice(0, 50), suspects: byId(suspects).slice(-50) };
}

/** One red file of this run: `passed` = green on one of its retries (up to MAX_ATTEMPTS runs in all). */
export interface RedFile { file: string; output: string; passed: boolean }

/**
 * The verdict on the red files of a run.
 *   - A file the diff touches blocks: its author is changing it.
 *   - A quarantined file blocks only when red on every attempt (a deterministic break); green once,
 *     it is spared and reported.
 *   - Any other red blocks, on a PR always. On main (`onMain`) it is the evidence of instability:
 *     green on a retry of the same sha enters as `flaky` (spared); red on every attempt on a file the
 *     diff does not reach becomes a suspect (still blocking) that enters only if it later flips.
 */
export function judgeReds(reds: RedFile[], state: State, reached: ((file: string) => boolean) | null, touched: Set<string>, onMain: boolean): { blocking: string[]; events: Event[] } {
  const known = quarantinedIds(state);
  const blocking: string[] = [];
  const events: Event[] = [];
  for (const r of reds) {
    if (touched.has(r.file)) { blocking.push(r.file); continue; }
    if (known.has(r.file)) {
      events.push({ id: r.file, kind: "fail", log: r.output });
      if (!r.passed) blocking.push(r.file);
      continue;
    }
    if (onMain && r.passed) { events.push({ id: r.file, kind: "quarantine", cause: "flaky", log: r.output }); continue; }
    blocking.push(r.file);
    if (onMain && reached && !reached(r.file)) events.push({ id: r.file, kind: "suspect", log: r.output });
  }
  return { blocking, events };
}
