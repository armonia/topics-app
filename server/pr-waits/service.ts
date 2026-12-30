/**
 * THE WAIT FOR A GITHUB PULL REQUEST EVENT (card 162b9a37).
 *
 * A chat declares "wake me when PR #N is merged / thrown out of the merge queue /
 * has its checks done, by this deadline". The server polls GitHub on a beat and
 * wakes the chat ONCE, with the outcome and the last queue state. No model turn
 * runs while it waits: the only thing that costs is one `gh` call per open wait.
 *
 * Same discipline as the mail waits: the state lives in the table, so a restart
 * loses nothing, and the wake is keyed by the wait id so a repeat after a crash
 * between the wake and the mark `delivered` is harmless (the chat route answers
 * `duplicate_message`).
 */
import type { Database } from "bun:sqlite";
import { spawnCapped, type Got } from "../services/ci-evidence";
import { judgeChecks, readHeadChecks, type ChecksVerdict } from "./checks";
import { wakeStored } from "../mail/waits/wake-batch";

export type PrUntil = "merged" | "dequeued" | "checks_done";
export const PR_UNTIL: readonly PrUntil[] = ["merged", "dequeued", "checks_done"];

/** What one look at GitHub says about the pull request. */
export interface PrSnapshot {
  state: "OPEN" | "CLOSED" | "MERGED";
  mergeCommit: string | null;
  inMergeQueue: boolean;
  /** GitHub's queue entry state (QUEUED, AWAITING_CHECKS, MERGEABLE, LOCKED, UNMERGEABLE) and place, when queued. */
  queueState: string | null;
  queuePosition: number | null;
  /** Open, out of the queue, and the last queue event a removal: its reason. */
  ejectedReason: string | null;
  /** Verdict on the head commit's checks (`judgeChecks`): PENDING while any is queued or running; UNKNOWN when they could not be read; null when there are none. */
  checks: string | null;
  /** The checks that are not green, by name. */
  checkNotes?: string;
  /** Closed without merging: the pull request that collected it, as its maintainers wrote. */
  successor?: number | null;
}

export type PrReader = (repo: string, number: number) => Promise<Got<PrSnapshot | null>>;

export interface PrWait {
  id: string;
  sessionKey: string;
  repo: string;
  prNumber: number;
  until: PrUntil;
  expiresAt: string;
  state: "open" | "matched" | "expired" | "cancelled";
  wakeText: string | null;
  wakeState: "none" | "pending" | "delivered" | "dropped";
  lastSeen: string | null;
}

export class PrWaitRefused extends Error {}

/** What the wake needs of its subject: the key, the chat, the words (the shape `chatWake` accepts). */
export type PrWakeTarget = { id: string; ownerId: string; wakeText: string | null };

export interface PrWaitsOptions {
  db: Database;
  read: PrReader;
  wakeChat: (target: PrWakeTarget) => Promise<"done" | "retry" | "gone">;
  chatOpen: (sessionKey: string) => boolean;
  now?: () => Date;
  newId?: () => string;
  onChanged?: (waitId: string) => void;
  /**
   * Pull requests a chat only names as what it waits for, with no wait of their
   * own (`server/close-state/service.ts`): looked at on a slower beat, nobody is
   * woken, their end is only reported to `onEnded`.
   */
  watched?: () => Array<{ repo: string; prNumber: number }>;
  /** A pull request seen merged or closed, whoever asked. */
  onEnded?: (repo: string, prNumber: number, state: "MERGED" | "CLOSED") => void;
  beatMs?: number;
}

/** One round in this many looks at the watched ones: 2 minutes at the default beat. */
const WATCH_EVERY = 4;

const MAX_WAIT_MS = 30 * 24 * 3_600_000;
const flat = (v: string, max: number) => Array.from(v, (ch) => { const c = ch.charCodeAt(0); return c < 32 || c === 127 || c === 0x2028 || c === 0x2029 ? " " : ch; }).join("").trim().slice(0, max);
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

interface Row {
  id: string; session_key: string; repo: string; pr_number: number; until_event: string; expires_at: string;
  state: string; wake_text: string | null; wake_state: string; last_seen: string | null;
}
const toWait = (r: Row): PrWait => ({
  id: r.id, sessionKey: r.session_key, repo: r.repo, prNumber: r.pr_number, until: r.until_event as PrUntil, expiresAt: r.expires_at,
  state: r.state as PrWait["state"], wakeText: r.wake_text, wakeState: r.wake_state as PrWait["wakeState"], lastSeen: r.last_seen,
});

function describe(s: PrSnapshot): string {
  const queue = s.inMergeQueue ? `in the merge queue (${s.queueState ?? "state unknown"}${s.queuePosition != null ? `, position ${s.queuePosition}` : ""})`
    : s.ejectedReason != null ? `thrown out of the merge queue (${flat(s.ejectedReason, 80) || "no reason given"})` : "not in the merge queue";
  return `${s.state}, ${queue}${s.mergeCommit ? `, merge commit ${s.mergeCommit.slice(0, 12)}` : ""}, checks ${s.checks ?? "none"}${s.checkNotes ? `; ${s.checkNotes}` : ""}`;
}

/** The outcome when the event happened, `null` while the wait goes on. A merged or closed pull request ends every wait: nothing else can happen. */
export function outcomeOf(until: PrUntil, s: PrSnapshot): string | null {
  if (s.state === "MERGED") return "merged";
  if (s.state === "CLOSED") return "closed without merging";
  if (until === "dequeued" && !s.inMergeQueue && s.ejectedReason != null) return "dequeued";
  if (until === "checks_done" && s.checks && s.checks !== "PENDING" && s.checks !== "EXPECTED" && s.checks !== "UNKNOWN") return `checks done (${s.checks})`;
  return null;
}

/** A reader that asks GitHub at most once per pull request in `ttlMs`, a failed read included. */
export function cachedPrReader(read: PrReader, ttlMs = 60_000, clock: () => number = Date.now): PrReader {
  const seen = new Map<string, { at: number; got: ReturnType<PrReader> }>();
  return (repo, number) => {
    const key = `${repo}#${number}`;
    const hit = seen.get(key);
    if (hit && clock() - hit.at < ttlMs) return hit.got;
    const got = read(repo, number);
    seen.set(key, { at: clock(), got });
    return got;
  };
}

/**
 * What a chat's pull request waits still owe it, for the goal loop: `running`
 * while one is open and not past its deadline, `wake-queued` while an outcome
 * has not reached the chat yet. The turn that answers a wake ends before the
 * sweep marks it `delivered`: its `user` row, stored under the wake's key, says
 * it arrived. An unreadable table counts as nothing.
 */
export function prWaitState(db: Database, sessionKey: string, now: Date): "running" | "wake-queued" | "none" {
  try {
    if (db.query("SELECT 1 FROM pr_waits WHERE session_key = ? AND state = 'open' AND expires_at > ?").get(sessionKey, now.toISOString())) return "running";
    const owed = db.query("SELECT id FROM pr_waits WHERE session_key = ? AND wake_state = 'pending'").all(sessionKey) as Array<{ id: string }>;
    return owed.some((w) => !wakeStored(db, sessionKey, w.id)) ? "wake-queued" : "none";
  } catch { return "none"; }
}

export function createPrWaits(options: PrWaitsOptions) {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const changed = (id: string) => { try { options.onChanged?.(id); } catch (e) { console.warn("[pr-wait] change listener failed:", e); } };
  const get = (id: string): PrWait | null => { const r = db.query("SELECT * FROM pr_waits WHERE id = ?").get(id) as Row | null; return r ? toWait(r) : null; };

  function create(input: { sessionKey: string; repo: string; prNumber: number; until: string; expiresAt: string }): PrWait {
    if (!REPO.test(input.repo)) throw new PrWaitRefused("'repo' must be owner/name");
    if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) throw new PrWaitRefused("'number' must be a positive integer");
    if (!PR_UNTIL.includes(input.until as PrUntil)) throw new PrWaitRefused(`'until' must be one of ${PR_UNTIL.join(", ")}`);
    const deadlineMs = Date.parse(input.expiresAt);
    if (!Number.isFinite(deadlineMs)) throw new PrWaitRefused("a deadline is required (a valid time)");
    if (deadlineMs <= now().getTime()) throw new PrWaitRefused("the deadline is already past");
    if (deadlineMs - now().getTime() > MAX_WAIT_MS) throw new PrWaitRefused("the deadline is at most 30 days away");
    // Asked again (a chat re-declares its wait after a restart or a new turn): the open
    // one takes the new deadline, so the chat reads one wait and gets one wake.
    mergeTwins();
    const same = db.query("SELECT id FROM pr_waits WHERE state = 'open' AND session_key = ? AND repo = ? COLLATE NOCASE AND pr_number = ? AND until_event = ?")
      .get(input.sessionKey, input.repo, input.prNumber, input.until) as { id: string } | null;
    if (same) {
      db.query("UPDATE pr_waits SET expires_at = ? WHERE id = ?").run(new Date(deadlineMs).toISOString(), same.id);
      changed(same.id);
      return get(same.id)!;
    }
    const id = newId();
    db.query("INSERT INTO pr_waits (id, session_key, repo, pr_number, until_event, expires_at, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(id, input.sessionKey, input.repo, input.prNumber, input.until, new Date(deadlineMs).toISOString(), now().toISOString());
    changed(id);
    return get(id)!;
  }

  /**
   * Open rows of one chat on one event of one pull request become the oldest of
   * them, with the longest deadline: rows written before `create` renewed, or
   * moved in by a hand-over, would otherwise wake the chat once each.
   */
  function mergeTwins(): void {
    const rows = db.query("SELECT id, session_key, repo, pr_number, until_event, expires_at FROM pr_waits WHERE state = 'open' ORDER BY created_at, id").all() as Row[];
    const kept = new Map<string, Row>();
    for (const r of rows) {
      const key = [r.session_key, r.repo.toLowerCase(), r.pr_number, r.until_event].join("\n");
      const first = kept.get(key);
      if (!first) { kept.set(key, r); continue; }
      if (r.expires_at > first.expires_at) {
        db.query("UPDATE pr_waits SET expires_at = ? WHERE id = ?").run(r.expires_at, first.id);
        first.expires_at = r.expires_at;
        changed(first.id);
      }
      cancel(r.id);
    }
  }

  function cancel(id: string): boolean {
    const r = db.query("UPDATE pr_waits SET state = 'cancelled' WHERE id = ? AND state = 'open'").run(id);
    if (r.changes > 0) changed(id);
    return r.changes > 0;
  }

  function close(w: PrWait, state: "matched" | "expired", text: string): void {
    const r = db.query("UPDATE pr_waits SET state = ?, wake_text = ?, wake_state = 'pending' WHERE id = ? AND state = 'open'").run(state, text, w.id);
    if (r.changes > 0) changed(w.id);
  }

  let round = 0;
  function reportEnd(repo: string, prNumber: number, seen: PrSnapshot): void {
    if (seen.state === "OPEN") return;
    try { options.onEnded?.(repo, prNumber, seen.state); } catch (e) { console.warn("[pr-wait] end listener failed:", e); }
  }
  async function lookAtWatched(): Promise<void> {
    for (const pr of options.watched?.() ?? []) {
      try {
        const got = await options.read(pr.repo, pr.prNumber);
        if (got.ok && got.value) reportEnd(pr.repo, pr.prNumber, got.value);
      } catch (e) { console.warn(`[pr-wait] reading ${pr.repo}#${pr.prNumber} failed:`, e); }
    }
  }

  /** One round: look at every open wait, close the ones whose event happened or whose deadline passed, deliver the wakes owed. */
  async function sweep(): Promise<{ matched: number; expired: number; delivered: number }> {
    const out = { matched: 0, expired: 0, delivered: 0 };
    mergeTwins();
    const open = db.query("SELECT id FROM pr_waits WHERE state = 'open'").all() as Array<{ id: string }>;
    for (const { id } of open) {
      // Read again at its turn: a look at GitHub takes seconds, and a hand-over may have given the wait to another chat.
      const w = get(id);
      if (w?.state !== "open") continue;
      if (!options.chatOpen(w.sessionKey)) { cancel(w.id); continue; }
      const ref = `${w.repo}#${w.prNumber}`;
      let seen: PrSnapshot | null = null;
      try {
        const got = await options.read(w.repo, w.prNumber);
        if (got.ok) seen = got.value;
      } catch (e) { console.warn(`[pr-wait] reading ${ref} failed:`, e); }
      if (seen) {
        reportEnd(w.repo, w.prNumber, seen);
        db.query("UPDATE pr_waits SET last_seen = ? WHERE id = ?").run(describe(seen), w.id);
        const outcome = outcomeOf(w.until, seen);
        if (outcome) {
          close(w, "matched", `Pull request ${ref}: ${outcome} (wait ${w.id}). Last state: ${describe(seen)}. You decide what to do now.`);
          out.matched++;
          continue;
        }
      }
      if (Date.parse(w.expiresAt) <= now().getTime()) {
        const last = get(w.id)?.lastSeen;
        close(w, "expired", `The wait for pull request ${ref} (${w.until}) reached its deadline without the event (wait ${w.id}). Last state seen: ${last ?? "never read"}. You decide what to do now.`);
        out.expired++;
      }
    }
    if (round++ % WATCH_EVERY === 0) await lookAtWatched();
    for (const { id } of db.query("SELECT id FROM pr_waits WHERE wake_state = 'pending'").all() as Array<{ id: string }>) {
      const w = get(id);
      if (!w) continue;
      let verdict: "done" | "retry" | "gone";
      try { verdict = await options.wakeChat({ id: w.id, ownerId: w.sessionKey, wakeText: w.wakeText }); }
      catch (e) { console.warn(`[pr-wait] wake of ${w.id} failed:`, e); verdict = "retry"; }
      if (verdict === "retry") continue;
      db.query("UPDATE pr_waits SET wake_state = ? WHERE id = ? AND wake_state = 'pending'").run(verdict === "done" ? "delivered" : "dropped", w.id);
      changed(w.id);
      if (verdict === "done") out.delivered++;
    }
    return out;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  return {
    create, cancel, sweep, get,
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void sweep().catch((e) => console.warn("[pr-wait] round failed:", e)).finally(() => { running = false; });
      }, options.beatMs ?? 30_000);
      timer.unref?.();
    },
    stop(): void { if (timer) clearInterval(timer); timer = null; },
  };
}

export type PrWaits = ReturnType<typeof createPrWaits>;

const QUERY = "query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){state mergeCommit{oid} mergeQueueEntry{state position} comments(last:10){nodes{body authorAssociation}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} timelineItems(last:10,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename ... on RemovedFromMergeQueueEvent{reason}}}}}}";

interface GraphqlPullRequest {
  state?: string;
  mergeCommit?: { oid?: string } | null;
  comments?: { nodes?: { body?: string; authorAssociation?: string }[] };
  mergeQueueEntry?: { state?: string; position?: number } | null;
  commits?: { nodes?: { commit?: { statusCheckRollup?: { state?: string } | null } }[] };
  timelineItems?: { nodes?: { __typename?: string; reason?: string }[] };
}

/** How a closing comment names the pull request that took the work (a redelivery, a train of several). */
const COLLECTED_INTO = /\b(?:superseded by|replaced by|included in|folded into|collected in(?:to)?|inside|dentro)\s+#(\d+)/i; // allow-italian: the phrase our trains write

/** The newest such comment wins. Only people with write access count: on a public repository anyone can comment. */
function successorOf(pr: GraphqlPullRequest): number | null {
  for (const c of [...(pr.comments?.nodes ?? [])].reverse()) {
    if (!["OWNER", "MEMBER", "COLLABORATOR"].includes(c.authorAssociation ?? "")) continue;
    const hit = COLLECTED_INTO.exec(c.body ?? "");
    if (hit) return Number(hit[1]);
  }
  return null;
}

async function judgeHead(rollup: string, repo: string, number: number, run: typeof spawnCapped): Promise<ChecksVerdict> {
  try { return judgeChecks(rollup, await readHeadChecks(repo, number, run), (n) => flat(n, 80)); }
  catch (e) { return { checks: "UNKNOWN", notes: `checks unreadable: ${flat(e instanceof Error ? e.message : String(e), 200)}` }; }
}

/**
 * The production reader: one GraphQL call by PR number. A call that fails is `ok: false`, never "no change".
 * The checks are read one by one (REST) only when the rollup cannot be trusted: red, or not green on a finished
 * pull request. That second read failing never hides a merge or a removal from the queue.
 */
export function ghPrReader(run: typeof spawnCapped = spawnCapped): PrReader {
  return async (repo, number) => {
    const [owner, name] = repo.split("/");
    const r = await run(["gh", "api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-F", `num=${number}`], process.cwd());
    if (r.code !== 0) return { ok: false, error: `gh api graphql exited ${r.code}: ${(r.err || r.out).trim().slice(0, 300)}` };
    try {
      const pr = (JSON.parse(r.out) as { data?: { repository?: { pullRequest?: GraphqlPullRequest | null } | null } }).data?.repository?.pullRequest;
      if (!pr) return { ok: true, value: null };
      const state = pr.state === "MERGED" || pr.state === "CLOSED" ? pr.state : "OPEN";
      const last = (pr.timelineItems?.nodes ?? []).at(-1);
      const queued = state === "OPEN" && pr.mergeQueueEntry != null;
      const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
      let judged: { checks: string | null; notes?: string } = { checks: rollup };
      if (rollup === "FAILURE" || rollup === "ERROR" || (rollup && rollup !== "SUCCESS" && state !== "OPEN")) {
        judged = await judgeHead(rollup, repo, number, run);
      }
      return { ok: true, value: {
        state: state as PrSnapshot["state"], mergeCommit: pr.mergeCommit?.oid ?? null, inMergeQueue: queued,
        queueState: pr.mergeQueueEntry?.state ?? null, queuePosition: pr.mergeQueueEntry?.position ?? null,
        ejectedReason: state === "OPEN" && !queued && last?.__typename === "RemovedFromMergeQueueEvent" ? last.reason ?? "" : null,
        checks: judged.checks, checkNotes: judged.notes,
        successor: state === "CLOSED" ? successorOf(pr) : null,
      } };
    } catch (e) { return { ok: false, error: `gh api graphql: unreadable answer (${e instanceof Error ? e.message : String(e)})` }; }
  };
}
