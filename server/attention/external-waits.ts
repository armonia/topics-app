/**
 * THE WAITS OF A CHAT THAT LIVE OUTSIDE ITS CLI (BGVIS-11).
 *
 * A chat whose turn closed may still be waiting on something nobody's process
 * runs: its card parked on a condition (`wait_for_condition`), grinding the
 * pre-review checks or queued for a land the merge has not confirmed yet
 * (`card-wait`); a mail it or its card waits for (`mail`); a scheduled job that
 * keeps its chat and will come back to it (`scheduled`). Every one of them is a
 * row in the database, so the chat's task map is rebuilt from the database:
 * at boot, and at every transition its writers announce.
 *
 * Three layers, each testable on its own:
 *   - the pure composers (rows in, tasks out);
 *   - the reader (`readExternalWaits`), the one place that knows the tables;
 *   - the registry (`refreshExternalWaits`), which keeps the last reading per
 *     session and tells the listener only the sessions whose waits changed.
 *
 * The task map writers fold the registry's tasks in with `withExternalWaits`
 * (`boot/tracker.ts`, the chat route's turn end), like the commands and the
 * sub-agents. The store keeps them out of every clock of the process
 * (`processCountingTaskCount`, `isExternalWaitKind`).
 */
import type { Database } from "bun:sqlite";
import { isExternalWaitKind, type AttentionTask, type AttentionTaskMap } from "../../shared/attention";

type TaskInfo = Omit<AttentionTask, "id">;

// ─────────────────────────────────────────────────────────────────────────────
// Pure composers
// ─────────────────────────────────────────────────────────────────────────────

/** The card fields a `card-wait` reads. */
export interface CardWaitRow {
  id: string;
  status: string;
  dispatchState: string | null;
  waitReason: string | null;
  checksState: string | null;
  /** The live checks registry confirms a run for this card (`checks-lights.ts`: the row alone may lie). */
  checksLive: boolean;
  landIntent: string | null;
  stage: string | null;
  landingState: string | null;
  /** Since when, as the row knows it. */
  since: string;
}

/** A readable reason: the wait key of a mail wait (`mail-wait:<id>`) says less than the plain mail label below. */
function waitLabel(reason: string | null): string {
  const r = reason?.trim();
  if (!r) return "in attesa";
  if (r.startsWith("mail-wait:")) return "in attesa di una mail";
  return r;
}

/**
 * What a chat's card makes it wait on, or null. In order: parked on a
 * condition (a card back in `todo` with the reason its agent declared: a
 * `waiting` chip left on a card in review or backlog with no reason is an old
 * chip, not a wait, cf. `shared-children.ts`), then the pre-review checks (only when the live registry confirms
 * them, never the row alone), then a land queued in the CI phase that the
 * merge has not confirmed (`land_intent` with `stage = 'ci'` on a card still in
 * review: the queue itself lives in memory, these columns survive it).
 */
export function cardWaitTask(card: CardWaitRow): TaskInfo | null {
  if (card.status === "done") return null;
  if (card.dispatchState === "waiting" && card.status === "todo" && card.waitReason?.trim()) return { kind: "card-wait", label: waitLabel(card.waitReason), startedAt: card.since };
  if (card.checksState === "running" && card.checksLive) return { kind: "card-wait", label: "check pre-review", startedAt: card.since };
  if (card.status === "review" && card.landIntent && card.stage === "ci" && card.landingState !== "landed") {
    return { kind: "card-wait", label: "merge in coda", startedAt: card.since };
  }
  return null;
}

/** The mail wait fields a `mail` task reads. */
export interface MailWaitRow { id: string; fromMatch: string; createdAt: string }

export function mailWaitTask(wait: MailWaitRow): TaskInfo {
  return { kind: "mail", label: wait.fromMatch, startedAt: wait.createdAt };
}

/** The pull request wait fields a `pr` task reads. */
export interface PrWaitRow { id: string; prNumber: number; createdAt: string }

export function prWaitTask(wait: PrWaitRow): TaskInfo {
  return { kind: "pr", label: `PR #${wait.prNumber}`, startedAt: wait.createdAt };
}

/** The local wait fields a `local` task reads. */
export interface LocalWaitRow { id: string; kind: string; target: string; createdAt: string }

export function localWaitTask(wait: LocalWaitRow): TaskInfo {
  // A path is named by its last part, what a person recognises in a one-line label.
  const label = wait.kind === "file" ? wait.target.split(/[\\/]/).filter(Boolean).pop() ?? wait.target : wait.kind === "pid" ? `pid ${wait.target}` : wait.target;
  return { kind: "local", label, startedAt: wait.createdAt };
}

/** The job fields a `scheduled` task reads. */
export interface ScheduledJobRowLite {
  id: string;
  name: string;
  enabled: boolean;
  awaitingOwner: boolean;
  nextRunAt: string | null;
  /** A run of the job is starting or running now. */
  running: boolean;
  /** The schedule's kind: only `at` happens once. */
  scheduleKind: string;
  createdAt: string;
}

/**
 * A job that keeps its chat comes back to it: while it is on with a next run
 * ahead, or while a run is open. A recurring one is shown and never counted as
 * a wait that closes (`recurring`), like the CLI's recurring crons.
 */
export function scheduledJobTask(job: ScheduledJobRowLite, now: Date): TaskInfo | null {
  const ahead = job.enabled && !job.awaitingOwner && !!job.nextRunAt && Date.parse(job.nextRunAt) > now.getTime();
  if (!ahead && !job.running) return null;
  return { kind: "scheduled", label: job.name, startedAt: job.createdAt, ...(job.scheduleKind !== "at" ? { recurring: true } : {}) };
}

/**
 * A chat's task map with its external waits replaced by `external`: the same
 * contract as `withCommandTask` and `withSubagentTask`, a map in and the map
 * out. A task already in the map keeps its `startedAt`, so a re-reading is no news.
 */
export function withExternalWaits(tasks: Readonly<AttentionTaskMap>, external: Readonly<AttentionTaskMap>): AttentionTaskMap {
  const out: AttentionTaskMap = {};
  for (const [id, t] of Object.entries(tasks)) if (!isExternalWaitKind(t.kind)) out[id] = t;
  for (const [id, t] of Object.entries(external)) out[id] = tasks[id] && tasks[id].kind === t.kind ? { ...t, startedAt: tasks[id].startedAt } : t;
  return out;
}

/** The same waits, compared on what the person reads: kind, label, recurring. */
export function sameExternalWaits(a: Readonly<AttentionTaskMap> | undefined, b: Readonly<AttentionTaskMap> | undefined): boolean {
  const ka = Object.keys(a ?? {}).sort();
  const kb = Object.keys(b ?? {}).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((id, i) => {
    if (id !== kb[i]) return false;
    const x = a![id], y = b![id];
    return x.kind === y.kind && x.label === y.label && !!x.recurring === !!y.recurring;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// The reader
// ─────────────────────────────────────────────────────────────────────────────

export interface ExternalWaitsReadDeps {
  /** `checksGate.isRunning`, or null while the route is not built: then no checks count. */
  isChecksRunning?: ((taskId: string) => boolean) | null;
}

function add(out: Map<string, AttentionTaskMap>, sessionKey: string | null | undefined, id: string, task: TaskInfo | null): void {
  if (!sessionKey || !task) return;
  const map = out.get(sessionKey) ?? {};
  map[id] = task;
  out.set(sessionKey, map);
}

/** The reads that already said why they failed: one line each, not one per announcement. */
const warnedReads = new Set<string>();

/**
 * Runs a read; one that fails (a table an old copy lacks, a column renamed)
 * contributes nothing, and says so once in the log instead of going silent.
 */
function rows<T>(db: Database, name: string, sql: string, ...params: Array<string | number>): T[] {
  try { return db.query(sql).all(...params) as T[]; } catch (err) {
    if (!warnedReads.has(name)) {
      warnedReads.add(name);
      console.warn(`[external-waits] the ${name} read failed, those waits are not shown:`, err instanceof Error ? err.message : err);
    }
    return [];
  }
}

/**
 * Every chat's external waits, by session key, as the database says now. The
 * card's chat is the topic it runs in (`assigned_topic_id`) or, once a park
 * emptied that, its own chat (`topic_id`, never cleared).
 */
export function readExternalWaits(db: Database, now: Date, deps: ExternalWaitsReadDeps = {}): Map<string, AttentionTaskMap> {
  const out = new Map<string, AttentionTaskMap>();
  const live = deps.isChecksRunning ?? null;

  const cards = rows<{
    id: string; status: string; dispatch_state: string | null; wait_reason: string | null; checks_state: string | null;
    land_intent: string | null; stage: string | null; landing_state: string | null; since: string | null; updated_at: string; session_key: string | null;
  }>(db, "cards", `SELECT t.id, t.status, t.dispatch_state, t.wait_reason, t.checks_state, t.land_intent, t.stage, t.landing_state,
            CASE WHEN t.dispatch_state = 'waiting' THEN t.wait_since WHEN t.checks_state = 'running' THEN t.checks_at ELSE t.land_intent_at END AS since,
            t.updated_at, tp.session_key
       FROM tasks t JOIN topics tp ON tp.id = COALESCE(t.assigned_topic_id, t.topic_id)
      WHERE t.archived = 0 AND t.status != 'done'
        AND ((t.dispatch_state = 'waiting' AND t.status = 'todo' AND TRIM(COALESCE(t.wait_reason, '')) != '') OR t.checks_state = 'running' OR (t.status = 'review' AND t.land_intent IS NOT NULL AND t.stage = 'ci'))`);
  for (const c of cards) {
    let checksLive = false;
    if (c.checks_state === "running" && live) { try { checksLive = live(c.id); } catch { checksLive = false; } }
    add(out, c.session_key, `card-wait:${c.id}`, cardWaitTask({
      id: c.id, status: c.status, dispatchState: c.dispatch_state, waitReason: c.wait_reason, checksState: c.checks_state, checksLive,
      landIntent: c.land_intent, stage: c.stage, landingState: c.landing_state, since: c.since ?? c.updated_at,
    }));
  }

  const waits = rows<{ id: string; owner_kind: string; owner_id: string; from_match: string; created_at: string; session_key: string | null }>(db, "mail waits",
    `SELECT w.id, w.owner_kind, w.owner_id, w.from_match, w.created_at,
            CASE WHEN w.owner_kind = 'chat' THEN w.owner_id ELSE tp.session_key END AS session_key
       FROM mail_waits w
       LEFT JOIN tasks t ON w.owner_kind = 'card' AND t.id = w.owner_id
       LEFT JOIN topics tp ON tp.id = COALESCE(t.assigned_topic_id, t.topic_id)
      WHERE w.status = 'open' AND w.expires_at > ?`, now.toISOString());
  for (const w of waits) add(out, w.session_key, `mail:${w.id}`, mailWaitTask({ id: w.id, fromMatch: w.from_match, createdAt: w.created_at }));

  // A chat waiting for a pull request event (`wait_for_pr`): the wait row is the chat's own session key.
  const prWaits = rows<{ id: string; session_key: string; pr_number: number; created_at: string }>(db, "pull request waits",
    "SELECT id, session_key, pr_number, created_at FROM pr_waits WHERE state = 'open' AND expires_at > ?", now.toISOString());
  for (const w of prWaits) add(out, w.session_key, `pr:${w.id}`, prWaitTask({ id: w.id, prNumber: w.pr_number, createdAt: w.created_at }));

  const localWaits = rows<{ id: string; session_key: string; kind: string; target: string; created_at: string }>(db, "local waits",
    "SELECT id, session_key, kind, target, created_at FROM local_waits WHERE state = 'open' AND expires_at > ?", now.toISOString());
  for (const w of localWaits) add(out, w.session_key, `local:${w.id}`, localWaitTask({ id: w.id, kind: w.kind, target: w.target, createdAt: w.created_at }));

  const jobs = rows<{
    id: string; name: string; enabled: number; awaiting_owner: number; next_run_at: string | null; schedule_json: string;
    created_at: string; running: number; session_key: string | null;
  }>(db, "scheduled jobs", `SELECT j.id, j.name, j.enabled, j.awaiting_owner, j.next_run_at, j.schedule_json, j.created_at,
            EXISTS (SELECT 1 FROM scheduled_job_runs r WHERE r.job_id = j.id AND r.status IN ('starting', 'running')) AS running,
            (SELECT r.process_ref FROM scheduled_job_runs r WHERE r.job_id = j.id AND r.process_ref IS NOT NULL ORDER BY r.created_at DESC LIMIT 1) AS session_key
       FROM scheduled_jobs j
      WHERE j.deleted_at IS NULL AND COALESCE(j.shadow, 0) = 0
        AND json_extract(j.action_json, '$.kind') = 'agent' AND json_extract(j.action_json, '$.chatMode') = 'keep'`);
  for (const j of jobs) {
    let scheduleKind = "cron";
    try { scheduleKind = String((JSON.parse(j.schedule_json) as { kind?: unknown }).kind ?? "cron"); } catch { /* an unreadable schedule is treated as recurring */ }
    add(out, j.session_key, `scheduled:${j.id}`, scheduledJobTask({
      id: j.id, name: j.name, enabled: j.enabled === 1, awaitingOwner: j.awaiting_owner === 1, nextRunAt: j.next_run_at,
      running: j.running === 1, scheduleKind, createdAt: j.created_at,
    }, now));
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// The registry
// ─────────────────────────────────────────────────────────────────────────────

export interface ExternalWaitsConfig {
  /** The database's reading now (`readExternalWaits`). */
  read: (now: Date) => Map<string, AttentionTaskMap>;
  /** A session whose external waits changed: its chat's map is rewritten and the windows are told. */
  changed: (sessionKey: string) => void;
  /** The sessions whose saved task map still holds external waits: what a boot must rewrite even if the database has none left. */
  persisted?: () => string[];
}

let config: ExternalWaitsConfig | null = null;
let current = new Map<string, AttentionTaskMap>();
let pending: ReturnType<typeof setTimeout> | null = null;

/** How long a burst of announcements (a board refresh, a sweep) waits to become one reading. */
const COALESCE_MS = 200;

export function configureExternalWaits(next: ExternalWaitsConfig | null): void {
  config = next;
  current = new Map();
  cardSignatures.clear();
  if (pending) clearTimeout(pending);
  pending = null;
}

/** The external waits of a session as last read: what the map writers fold in. */
export function externalWaitsOf(sessionKey: string): AttentionTaskMap {
  return current.get(sessionKey) ?? {};
}

/** Every session's external waits as last read, or null before anything configured the registry. */
export function allExternalWaits(): ReadonlyMap<string, AttentionTaskMap> | null {
  return config ? current : null;
}

/**
 * Read the database again and tell the listener every session whose waits
 * changed, appeared or ended. Returns those sessions. Never throws.
 */
export function refreshExternalWaits(now = new Date()): string[] {
  if (!config) return [];
  let next: Map<string, AttentionTaskMap>;
  try { next = config.read(now); } catch (err) { console.warn("[external-waits] read failed:", err); return []; }
  const changed: string[] = [];
  for (const key of new Set([...current.keys(), ...next.keys()])) if (!sameExternalWaits(current.get(key), next.get(key))) changed.push(key);
  current = next;
  for (const key of changed) { try { config.changed(key); } catch (err) { console.warn("[external-waits] listener failed:", err); } }
  return changed;
}

/**
 * The boot's reading (the waits survive a restart): every session the database
 * names, and every one whose saved map still holds an external wait, is
 * rewritten, whatever the registry remembered.
 */
export function rebuildExternalWaits(now = new Date()): string[] {
  if (!config) return [];
  let persisted: string[] = [];
  try { persisted = config.persisted?.() ?? []; } catch { persisted = []; }
  current = new Map();
  for (const key of persisted) current.set(key, { "boot:stale": { kind: "card-wait", label: "", startedAt: "" } });
  return refreshExternalWaits(now);
}

/** The fields of a card frame an external wait reads: a frame that moves none of them is no news here. */
const CARD_FIELDS = ["status", "archived", "dispatchState", "waitReason", "checksState", "landIntent", "stage", "landingState", "assignedTopicId", "topicId"] as const;
const cardSignatures = new Map<string, string>();
/** Past this many cards the memory starts again: a forgotten card costs one extra reading, nothing more. */
const CARD_SIGNATURES_KEEP = 5000;

/**
 * An outbound frame (`broadcastToAll`): a mail wait or a card whose wait
 * fields moved asks for a reading. A card frame that moves none of them (a
 * comment, the live usage every few seconds) does not: every reading is the
 * three queries above.
 */
export function noteExternalWaitFrame(message: { type?: unknown; task?: unknown }): void {
  if (!config || typeof message.type !== "string") return;
  if (message.type === "mail-wait:changed" || message.type === "local-wait:changed") { noteExternalWaitChanged(); return; }
  if (!message.type.startsWith("task:") || message.type === "task:usage-live") return;
  const task = message.task as Record<string, unknown> | undefined;
  if (!task || typeof task.id !== "string" || message.type === "task:deleted" || message.type === "task:created") { noteExternalWaitChanged(); return; }
  const signature = JSON.stringify(CARD_FIELDS.map((f) => task[f] ?? null));
  if (cardSignatures.get(task.id) === signature) return;
  if (cardSignatures.size >= CARD_SIGNATURES_KEEP) cardSignatures.clear();
  cardSignatures.set(task.id, signature);
  noteExternalWaitChanged();
}

/**
 * Something an external wait reads changed (a card frame, a mail wait, a
 * scheduled run): one reading soon, shared by the whole burst.
 */
export function noteExternalWaitChanged(): void {
  if (!config || pending) return;
  pending = setTimeout(() => { pending = null; refreshExternalWaits(); }, COALESCE_MS);
  (pending as { unref?: () => void }).unref?.();
}
