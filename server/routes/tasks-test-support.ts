/**
 * IL BANCO DI PROVA DELLE ROTTE DEI TASK, in un posto solo.
 *
 * `matchRoute` e' una copia FEDELE di quella in `server/utils.ts` (stessa
 * lunghezza stretta, stessa decodifica dei parametri): se le due divergono, i
 * test provano un instradamento che in produzione non avviene.
 *
 * Estratto il 18/08 quando `tasks.test.ts` ha sfondato il cancello di dimensione
 * (3.106 righe, tetto 3.055) e la meta' sull'atterraggio se n'e' andata in
 * `tasks.landing.test.ts`. Un banco solo per i due file: se lo schema o le
 * sessioni finte divergessero, i due test parlerebbero di due produzioni.
 */
import { Database } from "bun:sqlite";
import type { AppContext, RouteHandler } from "../types";
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../scripts/lib/bridge/session-token";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { writeWorkflowRules } from "../services/board-workflow";
import type { CiPhaseMode } from "../../shared/workflow";
import { FAULT_REPORTERS_DDL, STEP_OWNERS_DDL, TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL, TASK_WORK_MARKS_DDL } from "../db/test-schema";

export function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, archived INTEGER NOT NULL DEFAULT 0)`);
  db.run(`CREATE TABLE topics (
    id TEXT PRIMARY KEY,
    name TEXT,
    session_key TEXT UNIQUE,
    project_path TEXT,
    worktree_id TEXT,
    parent_id TEXT,
    provider TEXT,
    icon TEXT NOT NULL DEFAULT 'MessageSquare'
  )`);
  // The global coordinator role is deliberately table-backed. Keeping this in
  // the shared route harness lets focused wrapper tests exercise the same
  // session-key join used in production, without granting anything to the
  // ordinary fake topics below.
  db.run(`CREATE TABLE global_orchestrator_sessions (
    scope TEXT PRIMARY KEY CHECK (scope = 'global'),
    topic_id TEXT NOT NULL UNIQUE REFERENCES topics(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  db.run(TASKS_DDL);
  db.run(FAULT_REPORTERS_DDL);
  for (const statement of STEP_OWNERS_DDL.split(";")) db.run(statement);
  db.run(TASKS_FK_STUBS_DDL);
  db.run("CREATE TABLE IF NOT EXISTS scheduled_review_outcomes (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, commit_sha TEXT, outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', at TEXT NOT NULL)");
  db.run(TASK_LABELS_DDL); // migration 100 — rowToTask la legge per OGNI task
  db.run(TASK_WORK_MARKS_DDL);
  db.run(`CREATE UNIQUE INDEX idx_tasks_claude_task_id ON tasks(claude_task_id) WHERE claude_task_id IS NOT NULL`);
  db.run(`CREATE TABLE board_settings (
    project_id TEXT PRIMARY KEY, require_approval_for_done INTEGER DEFAULT 0,
    require_review_before_done INTEGER DEFAULT 0, block_status_with_pending INTEGER DEFAULT 0,
    only_lead_can_change_status INTEGER DEFAULT 0, max_agents INTEGER DEFAULT 5, auto_expire_hours INTEGER DEFAULT 24,
    auto_dispatch INTEGER NOT NULL DEFAULT 0, dispatch_effort TEXT NOT NULL DEFAULT 'medium',
    dispatch_use_worktree INTEGER NOT NULL DEFAULT 1, dispatch_timeout_min INTEGER NOT NULL DEFAULT 20,
    dispatch_idle_min INTEGER NOT NULL DEFAULT 5,
    dispatch_auto_merge INTEGER NOT NULL DEFAULT 0,
    delegate_sight_ok INTEGER NOT NULL DEFAULT 0,
    max_agents_auto INTEGER, review_checks TEXT, dispatch_model TEXT, dispatch_fallback_order TEXT
  )`);
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment',
    -- migration 20260904190855: the assistant row an agent said this in.
    message_id TEXT,
    origin TEXT CHECK (origin IN ('interface', 'mcp', 'api', 'system')),
    -- migration 20260912081500: this row is a NOTE, not a reply.
    quiet INTEGER CHECK (quiet IN (0, 1)),
    -- migration 20261222185629: a note between agents.
    agent_note INTEGER CHECK (agent_note IN (0, 1)) DEFAULT NULL
  )`);
  db.run(`CREATE TABLE approvals (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, requested_by TEXT NOT NULL,
    approval_type TEXT NOT NULL, from_status TEXT, to_status TEXT, confidence_score REAL,
    rubric_scores TEXT, justification TEXT, status TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT, review_comment TEXT, created_at TEXT NOT NULL, reviewed_at TEXT, expires_at TEXT
  )`);
  // migration 065 — i tentativi del fan-out, ridotta a cio' che la rotta chiede.
  db.run(`CREATE TABLE task_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, topic_id TEXT, worktree_id TEXT, branch TEXT, model TEXT,
    state TEXT NOT NULL DEFAULT 'running', commit_sha TEXT, files_changed INTEGER,
    insertions INTEGER, deletions INTEGER, summary TEXT, error TEXT,
    agent_ms INTEGER NOT NULL DEFAULT 0, agent_tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, ended_at TEXT, selected_at TEXT, UNIQUE (task_id, idx)
  )`);
  // migration 20260915230316 - the delivery a restart must not forget, plus
  // 20260917003149 - how many times a boot has already restarted its round.
  db.run(`CREATE TABLE pending_deliveries (
    task_id TEXT PRIMARY KEY, pathname TEXT NOT NULL, body_json TEXT NOT NULL,
    commit_sha TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    rounds INTEGER NOT NULL DEFAULT 0
  )`);
  return db;
}

// Faithful copy of server/utils.ts:matchRoute (length-strict, decodes params).
/**
 * The board's CI rule for every board of this database (the global row): the default is `after`, and
 * the tests of the phase that measures BEFORE the land say so here.
 */
export function setCiPhaseMode(db: Database, mode: CiPhaseMode): Database {
  db.run("CREATE TABLE IF NOT EXISTS board_workflow_rules (scope TEXT PRIMARY KEY, ci_phase INTEGER, person_paths TEXT, scheduled_review_minutes INTEGER, reviewer_models TEXT, reviewer_covers TEXT, updated_at TEXT NOT NULL)");
  writeWorkflowRules(db, "*", { ciPhase: mode }, new Date().toISOString());
  return db;
}

export function matchRoute(pathname: string, pattern: string): Record<string, string> | null {
  const pp = pattern.split("/"), xp = pathname.split("/");
  if (pp.length !== xp.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    if (pp[i].startsWith(":")) params[pp[i].slice(1)] = decodeURIComponent(xp[i]);
    else if (pp[i] !== xp[i]) return null;
  }
  return params;
}

// Map known session keys → project path, so resolveSession takes the topic branch.
// `topicId` feeds the own-steps carve-out (agent may close subtasks of the task
// bound to its topic).
export const SESSIONS: Record<string, { projectPath: string; name: string; topicId?: string }> = {
  s1: { projectPath: "/proj/one", name: "topic-one", topicId: "top-s1" },
  s2: { projectPath: "/proj/two", name: "topic-two" },
  // A catch-all ("generale") dispatch: the topic's cwd is a per-task private dir
  // that maps to NO real board — the agent's own task lives on a different
  // project_id, reachable only via assigned_topic_id.
  sCatch: { projectPath: "/home/.topics/workspace/tasks/abc123", name: "generale-agent", topicId: "top-catch" },
};

export function makeCtx(
  db: Database,
  broadcasts: unknown[],
  extraSessions: Record<string, { projectPath: string; name: string; topicId?: string }> = {},
) {
  return {
    db,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
    readJSON: (req: Request) => req.json(),
    matchRoute,
    broadcastToAll: (m: unknown) => { broadcasts.push(m); },
    getTopicBySessionKey: (sk: string) => {
      const session = SESSIONS[sk] ?? extraSessions[sk];
      return session
        ? ({ id: session.topicId, projectPath: session.projectPath, name: session.name } as unknown as ReturnType<AppContext["getTopicBySessionKey"]>)
        : null;
    },
    // La potatura di un tentativo perdente archivia la sua chat. Qui non ci sono
    // chat vere: lo stub dice «non c'è» invece di lasciare che il `catch` di
    // `reapAttemptWorkspace` stampi un TypeError per ogni perdente.
    getTopicById: () => null,
    // `existsSync` dei path fittizi (/allowed/...) restituirebbe sempre false:
    // stub che lascia passare tutti i path, cosi' i test non dipendono dal disco.
    fileExistsSync: () => true,
  } as unknown as AppContext;
}

/**
 * The board interface marks the calls it makes, so by default a test that
 * creates, merges or archives a card on a board route plays the person; pass `headers` (even
 * `{}`) or use `rawCall` to play an automation.
 */
export function call(router: RouteHandler, method: string, path: string, body?: unknown, headers?: HeadersInit) {
  // What only the app sends: a card created on the board, the board's merge switch (a person's),
  // a merge or an archive pressed on the board (a person's answer to the card).
  const fromInterface = headers === undefined && (
    (method === "POST" && /^\/api\/boards\/[^/]+\/tasks(\/[^/]+\/merge)?$/.test(path))
    || (method === "DELETE" && /^\/api\/boards\/[^/]+\/tasks\/[^/?]+(\?|$)/.test(path))
    || (method === "PATCH" && /^\/api\/boards\/[^/]+\/settings$/.test(path) && !!body && typeof body === "object" && "dispatchAutoMerge" in body));
  const base = fromInterface ? { "X-Topics-Action-Origin": "interface" } : headers;
  return rawCall(router, method, path, body, withOwnSessionToken(path, base));
}

/**
 * A session route called through `call` plays that session's own bridge, so it
 * carries the session's token (`lib/session-token.ts`). A test that sends its
 * own token header keeps it; `rawCall` sends none, as a bare shell would.
 */
export function withOwnSessionToken(path: string, headers?: HeadersInit): HeadersInit | undefined {
  const session = path.match(/^\/api\/(?:sessions|orchestrator-sessions)\/([^/?]+)/)?.[1];
  if (!session) return headers;
  const merged = new Headers(headers);
  if (!merged.has(SESSION_TOKEN_HEADER)) {
    merged.set(SESSION_TOKEN_HEADER, mintSessionToken(topicsHome(), decodeURIComponent(session)));
  }
  return merged;
}

/** The request exactly as given: no interface marker, as a script would send it. */
export function rawCall(router: RouteHandler, method: string, path: string, body?: unknown, headers?: HeadersInit) {
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const req = new Request(`http://x${path}`, init);
  return Promise.resolve(router(req, new URL(req.url), new URL(req.url).pathname, method));
}

/**
 * The independent reviewer has already cleared every delivered commit with a green bar: an automatic
 * land needs that verdict (KANBAN-RECON-03), and the tests of the land itself are not about it.
 */
export function stubIndependentVerdict(db: Database): void {
  db.run(`CREATE TRIGGER stub_independent_verdict AFTER UPDATE ON tasks
    WHEN NEW.checks_state = 'pass' AND NEW.delivery_commit IS NOT NULL AND NEW.checks_json IS NOT NULL
      AND instr(NEW.checks_json, 'scheduled-review:' || lower(substr(NEW.delivery_commit, 1, 8))) = 0
    BEGIN
      UPDATE tasks SET checks_json = json_insert(checks_json, '$[#]', json_object(
        'name', 'review', 'cmd', 'scheduled-review:' || lower(substr(NEW.delivery_commit, 1, 8)),
        'ok', json('true'), 'code', 0, 'ms', 0, 'timedOut', json('false'), 'tail', ''))
      WHERE id = NEW.id;
    END`);
}
