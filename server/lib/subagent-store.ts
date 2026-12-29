/**
 * The `subagents` table (migration 20261001203100): one row per `spawn_agent`
 * child, written by the terminal router and read by the limits, the resume and
 * the result delivery. Every statement lives here, so the state machine of a
 * child is readable in one place:
 *
 *   running ──(idle 15 min after its report)──> retired
 *   running ──(stop_agent, tab closed, sweep, exit)──> stopped
 *   running ──(PTY gone without an exit frame)──> lost
 *   retired | stopped | lost ──(send_to_agent within 24 h)──> running
 *
 * Only `running` holds a slot in the limits (SUBAGENT-15).
 */
import { estimateBasis, HISTORY_CAP, type EstimateBasis } from "../../shared/task-countdown";
import { estimatePlan, type EstimatePlan } from "../../shared/work-measure";
import type { Database } from "bun:sqlite";
import { markSystemChat } from "./wake-adoption";
import type { SubAgentResult } from "./subagent-result";
import { noteSubagentWaitChanged } from "./subagent-wait-events";

/** The parent chat of a child, to tell its attention state the children changed (BGVIS-10). */
function announceChildChange(db: Db, id: string): void {
  try {
    const row = db.query("SELECT parent_session_key AS p FROM subagents WHERE id = ?").get(id) as { p: string } | null;
    noteSubagentWaitChanged(row?.p);
  } catch { /* a database that cannot answer announces nothing */ }
}

export type SubagentState = "running" | "retired" | "stopped" | "lost";
/**
 * Where the child runs: a Claude CLI in a PTY, or a chat of its own on the
 * Topics engine (openspec/changes/subagent-nativi). A native child has no
 * process: for it "retired" only means its turn is over and it holds no
 * slot.
 */
export type SubagentRuntime = "claude-code" | "topics";
/**
 * Why the child was born on its runtime: the call named it (`asked`), the
 * engine could not take it (`fallback`), or nothing was asked (`default`).
 * Only an `asked` CLI child stays on the CLI when resumed.
 */
export type SubagentRuntimeReason = "asked" | "fallback" | "default";

/** After this long, an ended child leaves `list_agents` and can no longer be resumed (SUBAGENT-14). */
export const SUBAGENT_RESUME_WINDOW_MS = 24 * 60 * 60_000;
/** A finished child idle this long after its report is retired (choice 5). */
export const SUBAGENT_RETIRE_IDLE_MS = 15 * 60_000;

export interface SubagentRow {
  id: string;
  parentSessionKey: string;
  name: string;
  model: string | null;
  agentType: string | null;
  effort: string | null;
  promptSnippet: string | null;
  cwd: string;
  branch: string | null;
  claudeSessionId: string | null;
  state: SubagentState;
  turnsReported: number;
  reportedAt: string | null;
  createdAt: string;
  endedAt: string | null;
  runtime: SubagentRuntime;
  /** The child chat's session key (`topic:<id8>`): native children only. */
  sessionKey: string | null;
  /** The engine's tool names the profile allows, null = no restriction. Native children only. */
  tools: string[] | null;
  /** The paired node this child's run lives on, set together with `remoteRunId`. Null = a local child. */
  remoteMachineId: string | null;
  /** The node's run id for this child (`node-client.ts#createRun`). Null = a local child. */
  remoteRunId: string | null;
}

type Db = Pick<Database, "query" | "run">;

interface RawRow {
  id: string; parent_session_key: string; name: string; model: string | null; agent_type: string | null;
  effort: string | null; prompt_snippet: string | null; cwd: string; branch: string | null;
  claude_session_id: string | null; state: SubagentState; turns_reported: number; reported_at: string | null;
  created_at: string; ended_at: string | null;
  runtime: string | null; session_key: string | null; tools: string | null;
  remote_machine_id: string | null; remote_run_id: string | null;
}

function parseTools(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : null;
  } catch {
    return null;
  }
}

const fromRaw = (r: RawRow): SubagentRow => ({
  id: r.id, parentSessionKey: r.parent_session_key, name: r.name, model: r.model, agentType: r.agent_type,
  effort: r.effort, promptSnippet: r.prompt_snippet, cwd: r.cwd, branch: r.branch,
  claudeSessionId: r.claude_session_id, state: r.state, turnsReported: r.turns_reported,
  reportedAt: r.reported_at, createdAt: r.created_at, endedAt: r.ended_at,
  runtime: r.runtime === "topics" ? "topics" : "claude-code", sessionKey: r.session_key, tools: parseTools(r.tools),
  remoteMachineId: r.remote_machine_id, remoteRunId: r.remote_run_id,
});

const COLUMNS = "id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, claude_session_id, state, turns_reported, reported_at, created_at, ended_at, runtime, session_key, tools, remote_machine_id, remote_run_id";

/**
 * Every read and write is best-effort: a database without the table (an old
 * test schema, a migration not yet applied) must never stop a terminal from
 * opening. The callers fall back to what they did before the table existed.
 */
function attempt<T>(fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * The estimate of a child of a runtime, from the children of that runtime that
 * finished, by the rows of the `subagents` table (created to ended), the most
 * recent first. `undefined` below the sample floor: no history, no estimate.
 */
export function childEstimate(db: Db, runtime: SubagentRow["runtime"]): EstimateBasis | undefined {
  const rows = db
    .query(
      `SELECT created_at AS c, ended_at AS e FROM subagents
        WHERE COALESCE(runtime, 'claude-code') = ? AND ended_at IS NOT NULL AND state IN ('retired', 'stopped')
        ORDER BY ended_at DESC LIMIT ?`,
    )
    .all(runtime, HISTORY_CAP) as Array<{ c: string; e: string }>;
  const durations = rows.map((r) => ({ agentMs: Date.parse(r.e) - Date.parse(r.c) }));
  return estimateBasis(durations) ?? undefined;
}

/** The estimate a child left with; null for one born before it was written, or with no history. */
export function subagentPlan(db: Db, id: string): EstimatePlan | null {
  return attempt(null, () => {
    const r = db.query("SELECT estimate_first_ms AS firstMs, estimate_revise_at_ms AS reviseAtMs, estimate_revised_ms AS revisedMs FROM subagents WHERE id = ?")
      .get(id) as (Omit<EstimatePlan, "firstMs"> & { firstMs: number | null }) | null;
    return r?.firstMs ? { ...r, firstMs: r.firstMs } : null;
  });
}

export function insertSubagent(
  db: Db,
  row: Omit<SubagentRow, "state" | "turnsReported" | "reportedAt" | "endedAt" | "runtime" | "sessionKey" | "tools" | "remoteMachineId" | "remoteRunId">
    & Partial<Pick<SubagentRow, "runtime" | "sessionKey" | "tools" | "remoteMachineId" | "remoteRunId">> & { runtimeReason?: SubagentRuntimeReason },
): void {
  attempt(undefined, () => {
    db.run(
      `INSERT OR REPLACE INTO subagents (id, parent_session_key, name, model, agent_type, effort, prompt_snippet, cwd, branch, claude_session_id, state, turns_reported, created_at, runtime, session_key, tools)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?, ?)`,
      [row.id, row.parentSessionKey, row.name, row.model, row.agentType, row.effort, row.promptSnippet, row.cwd, row.branch, row.claudeSessionId, row.createdAt,
        row.runtime ?? "claude-code", row.sessionKey ?? null, row.tools ? JSON.stringify(row.tools) : null],
    );
  });
  // The estimate it leaves with, once: read again later it would move with every child that finishes.
  attempt(undefined, () => {
    const basis = childEstimate(db, row.runtime ?? "claude-code");
    if (!basis) return;
    const plan = estimatePlan(basis);
    db.run("UPDATE subagents SET estimate_first_ms = ?, estimate_revise_at_ms = ?, estimate_revised_ms = ? WHERE id = ?",
      [plan.firstMs, plan.reviseAtMs, plan.revisedMs, row.id]);
  });
  if ((row.runtime ?? "claude-code") === "topics") markSystemChat(db, row.id, "subagent");
  // Its own statement: a database without the column still gets the row above.
  const reason = row.runtimeReason;
  if (reason) attempt(undefined, () => { db.run("UPDATE subagents SET runtime_reason = ? WHERE id = ?", [reason, row.id]); });
  noteSubagentWaitChanged(row.parentSessionKey);
}

/** Why the child was born where it was; null for a row older than the column. */
export function subagentRuntimeReason(db: Db, id: string): SubagentRuntimeReason | null {
  return attempt(null, () => {
    const r = db.query("SELECT runtime_reason AS v FROM subagents WHERE id = ?").get(id) as { v: string | null } | null;
    return r?.v === "asked" || r?.v === "fallback" || r?.v === "default" ? r.v : null;
  });
}

/**
 * A CLI child moves to the engine on resume (subagent-nativi). The row is
 * UPDATED, never replaced: its turns already reported and its results still
 * pending belong to the same child, and a fresh row restarted the numbering
 * at turn 1, a key the dedup had already used (so every later result was lost).
 */
export function moveSubagentToEngine(db: Db, id: string, to: { sessionKey: string; tools: string[] | null; model: string | null }): void {
  attempt(undefined, () => {
    db.run(
      "UPDATE subagents SET runtime = 'topics', session_key = ?, tools = ?, model = COALESCE(?, model), state = 'running', ended_at = NULL WHERE id = ?",
      [to.sessionKey, to.tools ? JSON.stringify(to.tools) : null, to.model, id],
    );
  });
}

/** A person opened this child: it is theirs from now on, across restarts (SUBAGENT-21). */
export function markSubagentEngaged(db: Db, id: string, at = new Date().toISOString()): void {
  attempt(undefined, () => { db.run("UPDATE subagents SET engaged_at = COALESCE(engaged_at, ?) WHERE id = ?", [at, id]); });
}

export function isSubagentEngaged(db: Db, id: string): boolean {
  return attempt(false, () => {
    const r = db.query("SELECT engaged_at AS v FROM subagents WHERE id = ?").get(id) as { v: string | null } | null;
    return !!r?.v;
  });
}

/** `machine: "local"`: the caller asked for this machine, so a child in line never leaves it. */
export function pinSubagentLocal(db: Db, id: string): void {
  attempt(undefined, () => { db.run("UPDATE subagents SET pinned_local = 1 WHERE id = ?", [id]); });
}

export function isSubagentPinnedLocal(db: Db, id: string): boolean {
  return attempt(false, () => {
    const r = db.query("SELECT pinned_local AS v FROM subagents WHERE id = ?").get(id) as { v: number | null } | null;
    return !!r?.v;
  });
}

/**
 * A native child still in line left for a paired node (SUBAGENT-42): its row becomes a node
 * child's, with no chat and no queued prompt, so nothing here sends its task a second time.
 */
export function moveQueuedSubagentToNode(db: Db, id: string, to: { machineId: string; runId: string; branch: string }): void {
  attempt(undefined, () => {
    db.run(
      "UPDATE subagents SET runtime = 'claude-code', session_key = NULL, queued_prompt = NULL, branch = ?, remote_machine_id = ?, remote_run_id = ? WHERE id = ?",
      [to.branch, to.machineId, to.runId, id],
    );
  });
}

/** This child's run moved to a paired node (sottoagenti-nodo, trace 2/3): both set together, never one without the other. */
export function markSubagentRemote(db: Db, id: string, remote: { machineId: string; runId: string }): void {
  attempt(undefined, () => {
    db.run("UPDATE subagents SET remote_machine_id = ?, remote_run_id = ? WHERE id = ?", [remote.machineId, remote.runId, id]);
  });
}

// ── A child on a node: silence and follow-ups ────────────────────────────────

/** The node did not answer about this run: keeps the first such moment, across restarts, and returns it. */
export function markRemoteSilent(db: Db, id: string, now = Date.now()): number {
  return attempt(now, () => {
    db.run("UPDATE subagents SET remote_silent_since = COALESCE(remote_silent_since, ?) WHERE id = ?", [now, id]);
    return remoteSilentSince(db, id) ?? now;
  });
}

export function remoteSilentSince(db: Db, id: string): number | null {
  return attempt(null, () => (db.query("SELECT remote_silent_since AS v FROM subagents WHERE id = ?").get(id) as { v: number | null } | null)?.v ?? null);
}

export function clearRemoteSilent(db: Db, id: string): void {
  attempt(undefined, () => { db.run("UPDATE subagents SET remote_silent_since = NULL WHERE id = ?", [id]); });
}

export function remoteMandateOf(db: Db, id: string): string | null {
  return attempt(null, () => (db.query("SELECT remote_mandate AS v FROM subagents WHERE id = ?").get(id) as { v: string | null } | null)?.v ?? null);
}

export function setRemoteMandate(db: Db, id: string, mandate: string): void {
  attempt(undefined, () => { db.run("UPDATE subagents SET remote_mandate = ? WHERE id = ?", [mandate, id]); });
}

/**
 * A follow-up started a new run for an ended node child: the same row works again. The spend
 * rows older than `run_id` belong to the run that ended, so the new one is measured from zero.
 */
export function reviveRemoteChild(db: Db, id: string, to: { machineId: string; runId: string; branch: string; priorRunId: string }): void {
  attempt(undefined, () => { db.run("UPDATE subagent_remote_spend SET run_id = ? WHERE subagent_id = ? AND run_id IS NULL", [to.priorRunId, id]); });
  attempt(undefined, () => {
    db.run(
      "UPDATE subagents SET state = 'running', ended_at = NULL, remote_silent_since = NULL, remote_machine_id = ?, remote_run_id = ?, branch = ? WHERE id = ?",
      [to.machineId, to.runId, to.branch, id],
    );
  });
  announceChildChange(db, id);
}

/** A child given up while its run was still going on the node: the same run is waited for again. */
export function resumeRemoteRun(db: Db, id: string, runId: string): void {
  attempt(undefined, () => {
    db.run("UPDATE subagents SET state = 'running', ended_at = NULL, remote_silent_since = NULL WHERE id = ? AND state = 'lost' AND remote_run_id = ?", [id, runId]);
  });
  announceChildChange(db, id);
}

/** Children whose run already sits on this node, right now: the seat `pickNodeForChild` fills next (SUBAGENT-27). */
/** Children working on THIS machine: what the memory gate counts as our own work (SUBAGENT-15). */
export function countRunningLocalChildren(db: Db): number {
  return attempt(0, () => {
    const r = db.query("SELECT COUNT(*) AS n FROM subagents WHERE remote_machine_id IS NULL AND state = 'running'").get() as { n: number } | null;
    return r?.n ?? 0;
  });
}

/** Local children of this parent whose row is younger than `since`, ended ones too. */
export function countLocalChildrenBornSince(db: Db, parentSessionKey: string, since: string): number {
  return attempt(0, () => {
    const r = db.query("SELECT COUNT(*) AS n FROM subagents WHERE parent_session_key = ? AND remote_machine_id IS NULL AND created_at >= ?").get(parentSessionKey, since) as { n: number } | null;
    return r?.n ?? 0;
  });
}

export function countRunningRemoteChildren(db: Db, machineId: string): number {
  return attempt(0, () => {
    const r = db.query("SELECT COUNT(*) AS n FROM subagents WHERE remote_machine_id = ? AND state = 'running'").get(machineId) as { n: number } | null;
    return r?.n ?? 0;
  });
}

/** The native child whose chat is this session, or null (a CLI child, a person's chat). */
export function getSubagentBySessionKey(db: Db, sessionKey: string): SubagentRow | null {
  return attempt(null, () => {
    const r = db.query(`SELECT ${COLUMNS} FROM subagents WHERE session_key = ?`).get(sessionKey) as RawRow | null;
    return r ? fromRaw(r) : null;
  });
}

/**
 * How many spawns sit above this session: 0 for a person's chat or terminal,
 * 1 for a child, 2 for a grandchild. It walks the rows, so a restart does not
 * reset it; a CLI child is keyed by its id, a native one by its chat's
 * session key.
 */
export function subagentDepth(db: Db, sessionKey: string): number {
  let depth = 0;
  const seen = new Set<string>();
  for (let key: string | undefined = sessionKey; key && !seen.has(key); ) {
    seen.add(key);
    const row: SubagentRow | null = getSubagent(db, key) ?? getSubagentBySessionKey(db, key);
    // An adopted chat is a person's chat placed under a parent: it starts a chain of its own.
    if (!row || isAdoptedSubagent(db, row.id)) break;
    depth++;
    key = row.parentSessionKey;
  }
  return depth;
}

/**
 * The session at the top of the spawn chain: the person's chat that started a
 * child, a grandchild, and so on. Returns `sessionKey` itself when it is not a
 * child. Used to put a child's browser into the window of the chat the person
 * is looking at, instead of a layout tab of its own for every child.
 */
export function rootSessionKeyOf(db: Db, sessionKey: string): string {
  let key = sessionKey;
  const seen = new Set<string>();
  while (!seen.has(key)) {
    seen.add(key);
    const row: SubagentRow | null = getSubagent(db, key) ?? getSubagentBySessionKey(db, key);
    if (!row?.parentSessionKey || isAdoptedSubagent(db, row.id)) break;
    key = row.parentSessionKey;
  }
  return key;
}

export function getSubagent(db: Db, id: string): SubagentRow | null {
  return attempt(null, () => {
    const r = db.query(`SELECT ${COLUMNS} FROM subagents WHERE id = ?`).get(id) as RawRow | null;
    return r ? fromRaw(r) : null;
  });
}

export function setSubagentState(db: Db, id: string, state: SubagentState, at = new Date().toISOString()): void {
  attempt(undefined, () => {
    db.run("UPDATE subagents SET state = ?, ended_at = CASE WHEN ? = 'running' THEN NULL ELSE ? END WHERE id = ?", [state, state, at, id]);
  });
  announceChildChange(db, id);
}

/**
 * Closes a node child's run: only while the row is still `running` it. `false`: a stop, another
 * check or a follow-up got there first, and this end is no longer news.
 */
export function endRemoteRun(db: Db, id: string, runId: string, state: SubagentState, at = new Date().toISOString()): boolean {
  const ended = attempt(false, () => db.run(
    "UPDATE subagents SET state = ?, ended_at = ? WHERE id = ? AND state = 'running' AND remote_run_id = ?",
    [state, at, id, runId],
  ).changes > 0);
  if (ended) announceChildChange(db, id);
  return ended;
}

export function setSubagentSessionId(db: Db, id: string, claudeSessionId: string): void {
  attempt(undefined, () => {
    db.run("UPDATE subagents SET claude_session_id = ? WHERE id = ?", [claudeSessionId, id]);
  });
}

/** A turn was reported: the dedup advances and the retire clock starts. */
export function markTurnReported(db: Db, id: string, turn: number, at = new Date().toISOString()): void {
  attempt(undefined, () => {
    db.run("UPDATE subagents SET turns_reported = MAX(turns_reported, ?), reported_at = ? WHERE id = ?", [turn, at, id]);
  });
}

/**
 * A native child's turn reaches its parent: written once, by the turn's name
 * (the user row it answers). `false` = it was already reported, and this
 * second result goes nowhere.
 */
export function claimTurnReport(db: Db, id: string, turnId: string, status: string, at = new Date().toISOString()): boolean {
  return attempt(false, () => db.run(
    "INSERT OR IGNORE INTO subagent_reported_turns (subagent_id, turn_id, status, reported_at) VALUES (?, ?, ?, ?)",
    [id, turnId, status, at],
  ).changes > 0);
}

/** A native child's chat opened the turn `turnId` (its stream started): from now on it is a turn. */
export function recordTurnStarted(db: Db, id: string, turnId: string, at = new Date().toISOString()): void {
  attempt(undefined, () => {
    db.run("INSERT OR IGNORE INTO subagent_started_turns (subagent_id, turn_id, started_at) VALUES (?, ?, ?)", [id, turnId, at]);
  });
}

/** The last turn the child's chat opened and its parent never heard of, or null. */
export function lastUnreportedTurn(db: Db, id: string): string | null {
  return attempt(null, () => {
    const last = db.query("SELECT turn_id FROM subagent_started_turns WHERE subagent_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(id) as { turn_id: string } | null;
    return last && !turnWasReported(db, id, last.turn_id) ? last.turn_id : null;
  });
}

/** Was this turn of the child reported already? */
export function turnWasReported(db: Db, id: string, turnId: string): boolean {
  return attempt(false, () => db.query("SELECT 1 FROM subagent_reported_turns WHERE subagent_id = ? AND turn_id = ?").get(id, turnId) != null);
}

/** How the child's last reported turn ended, or null when none is on record. */
export function lastReportedTurnStatus(db: Db, id: string): string | null {
  return attempt(null, () => (db.query("SELECT status FROM subagent_reported_turns WHERE subagent_id = ? ORDER BY reported_at DESC, rowid DESC LIMIT 1").get(id) as { status: string } | null)?.status ?? null);
}

/** Branches of every child a parent ever spawned, whatever its state: they are the parent's own history. */
export function subagentBranchesOf(db: Db, parentSessionKey: string): string[] {
  return attempt([], () => {
    const rows = db.query("SELECT branch FROM subagents WHERE parent_session_key = ? AND branch IS NOT NULL AND branch <> ''").all(parentSessionKey) as Array<{ branch: string }>;
    return rows.map((r) => r.branch);
  });
}

/** Running children: of one parent, or of the whole machine. */
export function runningSubagents(db: Db, parentSessionKey?: string): SubagentRow[] {
  return attempt([], () => {
    const rows = parentSessionKey
      ? db.query(`SELECT ${COLUMNS} FROM subagents WHERE state = 'running' AND parent_session_key = ? ORDER BY created_at`).all(parentSessionKey)
      : db.query(`SELECT ${COLUMNS} FROM subagents WHERE state = 'running' ORDER BY created_at`).all();
    return (rows as RawRow[]).map(fromRaw);
  });
}

/** Native children that are over (`retired`, `stopped`, `lost`): their chat may still be in view. */
export function endedNativeChildren(db: Db): SubagentRow[] {
  return attempt([], () => {
    const rows = db.query(`SELECT ${COLUMNS} FROM subagents WHERE runtime = 'topics' AND state != 'running' AND session_key IS NOT NULL`).all();
    return (rows as RawRow[]).map(fromRaw);
  });
}

/** A parent's children that ended within the resume window, newest first. */
export function endedSubagents(db: Db, parentSessionKey: string, now = Date.now()): SubagentRow[] {
  return attempt([], () => {
    const since = new Date(now - SUBAGENT_RESUME_WINDOW_MS).toISOString();
    const rows = db.query(
      `SELECT ${COLUMNS} FROM subagents WHERE parent_session_key = ? AND state != 'running' AND ended_at >= ? ORDER BY ended_at DESC`,
    ).all(parentSessionKey, since) as RawRow[];
    return rows.map(fromRaw);
  });
}

/** Can this ended child still be resumed, and if not, why. */
export function resumeVerdict(row: SubagentRow, now = Date.now()): { ok: true } | { ok: false; status: 409 | 410; reason: string } {
  if (row.state === "running") return { ok: false, status: 409, reason: "the sub-agent is running" };
  // A native child's history is its chat: there is no transcript to lose.
  if (row.runtime !== "topics" && !row.claudeSessionId) return { ok: false, status: 410, reason: "the sub-agent has no session to resume: its transcript was never found" };
  const endedAt = row.endedAt ? Date.parse(row.endedAt) : NaN;
  if (Number.isFinite(endedAt) && now - endedAt > SUBAGENT_RESUME_WINDOW_MS) {
    return { ok: false, status: 410, reason: `the sub-agent ended more than 24 hours ago (${row.endedAt}); its transcript is still on disk, spawn a new one to continue` };
  }
  return { ok: true };
}

// ── The prompt of a turn not opened yet ──────────────────────────────────────

export function setQueuedPrompt(db: Db, id: string, prompt: string | null): void {
  attempt(undefined, () => { db.run("UPDATE subagents SET queued_prompt = ? WHERE id = ?", [prompt, id]); });
}

export function queuedPromptOf(db: Db, id: string): string | null {
  return attempt(null, () => (db.query("SELECT queued_prompt AS v FROM subagents WHERE id = ?").get(id) as { v: string | null } | null)?.v ?? null);
}

// ── Results not yet delivered to the parent chat ─────────────────────────────

export function addPendingResult(db: Db, id: string, result: SubAgentResult): void {
  attempt(undefined, () => {
    const prev = pendingResultsOf(db, id).filter((r) => !(r.turn === result.turn && r.status === result.status));
    db.run("UPDATE subagents SET pending_results = ? WHERE id = ?", [JSON.stringify([...prev, result]), id]);
  });
  announceChildChange(db, id);
}

/** The pending result's card reached the parent chat as a row; only the parent's turn is still owed. */
export function markPendingResultRowWritten(db: Db, id: string, turn: number, status: string): void {
  attempt(undefined, () => {
    const all = pendingResultsOf(db, id);
    if (!all.some((r) => r.turn === turn && r.status === status)) return;
    const next = all.map((r) => (r.turn === turn && r.status === status ? { ...r, rowWritten: true as const } : r));
    db.run("UPDATE subagents SET pending_results = ? WHERE id = ?", [JSON.stringify(next), id]);
  });
}

export function clearPendingResult(db: Db, id: string, turn: number, status: string): void {
  attempt(undefined, () => {
    const rest = pendingResultsOf(db, id).filter((r) => !(r.turn === turn && r.status === status));
    db.run("UPDATE subagents SET pending_results = ? WHERE id = ?", [rest.length ? JSON.stringify(rest) : null, id]);
  });
  announceChildChange(db, id);
}

export function pendingResultsOf(db: Db, id: string): SubAgentResult[] {
  return attempt([], () => {
    const r = db.query("SELECT pending_results FROM subagents WHERE id = ?").get(id) as { pending_results: string | null } | null;
    const parsed: unknown = r?.pending_results ? JSON.parse(r.pending_results) : [];
    return Array.isArray(parsed) ? (parsed as SubAgentResult[]) : [];
  });
}

/**
 * A result of one of this parent's children is still on its way to the chat.
 * `stopped` and `lost` are excluded: a `stop_agent` on a child whose earlier
 * result never settled (its wake stuck behind a busy or held parent) left the
 * "about to resume" line lit forever, long after `list_agents` already called
 * the child gone. A result of a child that will
 * never run again is abandoned, not awaited: it still reaches the chat as a
 * plain row once the parent is free (`resultWakesParent`), it just stops
 * counting as work in progress.
 */
export function parentHasPendingResults(db: Db, parentSessionKey: string): boolean {
  return attempt(false, () => !!db.query(
    "SELECT 1 FROM subagents WHERE parent_session_key = ? AND pending_results IS NOT NULL AND state NOT IN ('stopped', 'lost') LIMIT 1",
  ).get(parentSessionKey));
}

/** Every result a restart found still owed to a parent chat. */
export function allPendingResults(db: Db): Array<{ row: SubagentRow; results: SubAgentResult[] }> {
  return attempt([], () => {
    const rows = db.query(`SELECT ${COLUMNS} FROM subagents WHERE pending_results IS NOT NULL`).all() as RawRow[];
    return rows.map((r) => ({ row: fromRaw(r), results: pendingResultsOf(db, r.id) })).filter((x) => x.results.length > 0);
  });
}

// ── Chats moved under a parent by hand (card 43ff321b) ────────────────────────
//
// An ADOPTED chat is a chat a person opened, placed under another chat by a
// person or by an agent allowed to. It is a native child's row, so the parent
// hears every turn it ends (`reportTurn`), writes to it with `send_to_agent`
// and finds it in `list_agents`. The `adopted_at` mark keeps off it what only
// a spawned child gets: tool trimming, depth, the archive after a turn, the
// stop of its quiet commands, the 24 h window, the 409 on slash commands.

/** Was this row adopted (moved under a parent), not spawned? False on a database older than the column. */
export function isAdoptedSubagent(db: Db, id: string): boolean {
  return attempt(false, () => {
    const r = db.query("SELECT adopted_at AS v FROM subagents WHERE id = ?").get(id) as { v: string | null } | null;
    return !!r?.v;
  });
}

/**
 * Put a chat that has no row under `parentSessionKey`. Born `retired`: it holds
 * no slot, and the next turn its chat opens sets it to work (`onNativeChildChatTurnStart`).
 * Engaged from the start, so the end of a turn never archives it. Its turn
 * numbering goes on from the turns already reported under an earlier adoption,
 * so the result dedup never sees a turn number twice.
 */
export function adoptChat(
  db: Db,
  chat: { id: string; sessionKey: string; parentSessionKey: string; name: string; cwd: string; adoptedBy: string },
  at = new Date().toISOString(),
): boolean {
  return attempt(false, () => {
    const prior = db.query("SELECT COUNT(*) AS n FROM subagent_reported_turns WHERE subagent_id = ?").get(chat.id) as { n: number } | null;
    db.run(
      `INSERT INTO subagents (id, parent_session_key, name, cwd, state, turns_reported, created_at, ended_at, runtime, session_key, engaged_at, adopted_at, adopted_by)
       VALUES (?, ?, ?, ?, 'retired', ?, ?, ?, 'topics', ?, ?, ?, ?)`,
      [chat.id, chat.parentSessionKey, chat.name, chat.cwd, prior?.n ?? 0, at, at, chat.sessionKey, at, at, chat.adoptedBy],
    );
    noteSubagentWaitChanged(chat.parentSessionKey);
    return true;
  });
}

/** Move a child row (adopted or spawned) under another parent: its pending results follow it. */
export function reparentSubagent(db: Db, id: string, parentSessionKey: string): void {
  const before = getSubagent(db, id)?.parentSessionKey;
  attempt(undefined, () => { db.run("UPDATE subagents SET parent_session_key = ? WHERE id = ?", [parentSessionKey, id]); });
  noteSubagentWaitChanged(before);
  noteSubagentWaitChanged(parentSessionKey);
}

/**
 * The chat stands alone again: its row goes, the chat and its messages stay.
 * The turns it reported stay too, so a later adoption numbers on from them.
 */
export function releaseSubagentRow(db: Db, id: string): void {
  const before = getSubagent(db, id)?.parentSessionKey;
  attempt(undefined, () => { db.run("DELETE FROM subagents WHERE id = ?", [id]); });
  noteSubagentWaitChanged(before);
}
