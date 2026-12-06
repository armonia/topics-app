/**
 * WHICH PROJECT A COORDINATION TURN WORKS FOR: the register of card actions.
 *
 * The board serves many projects, but the sessions that drive it (a master in
 * jcode, the sentinel, the maintainer, a chat in ~/.claude/jarvis) run in a
 * folder that names none of them: the hub charged all of it to Jarvis (06/12).
 * The fix splits a coordination turn among the projects of the cards it acts
 * on, and Topics is the one source of "which card, which project, what kind
 * of action": every card request through the API lands here.
 *
 * Topics does not know WHO called: board tools pass through the shared MCP
 * gateway and curl carries no session. The hub links an action to a turn by
 * the card id written in that turn's tool call; this register never guesses.
 *
 * Only two kinds are stored:
 *  - `write`: anything that changes a card (status, comment, review, land, create);
 *  - `read_one`: reading ONE card.
 * Wide reads (the whole board, a board's list, searches) are not acting on a
 * card: a control round that lists 20 boards stays topics-app's work, so they
 * are never stored.
 */
import type { Database } from "bun:sqlite";

export type CardActionKind = "write" | "read_one";

export interface CardAction {
  at: number;
  taskId: string | null;
  projectId: string;
  /** The board's folder, what the hub names projects by. */
  projectPath: string | null;
  kind: CardActionKind;
}

interface Classified { kind: CardActionKind | "read_wide"; projectId: string | null; taskRef: string | null }

const BOARD_TASK = /^\/api\/boards\/([^/]+)\/tasks\/([^/]+)(\/[^?]*)?$/;
const BOARD_LIST = /^\/api\/boards\/([^/]+)\/tasks\/?$/;
const ALL_BOARDS_TASK = /^\/api\/all-boards\/tasks\/([^/]+)(\/peek)?$/;

/** What a request does to the board; null when it is not a board request at all. */
export function classifyCardRequest(method: string, pathname: string): Classified | null {
  const m = method.toUpperCase();
  const read = m === "GET" || m === "HEAD";
  let r = BOARD_LIST.exec(pathname);
  if (r) return { kind: read ? "read_wide" : "write", projectId: decodeURIComponent(r[1]!), taskRef: null };
  r = BOARD_TASK.exec(pathname);
  if (r) return { kind: read ? "read_one" : "write", projectId: decodeURIComponent(r[1]!), taskRef: decodeURIComponent(r[2]!) };
  r = ALL_BOARDS_TASK.exec(pathname);
  // `by-topic/<id>` and the like are lookups, not a card read by id.
  if (r && !/^by-/.test(r[1]!)) return { kind: read ? "read_one" : "write", projectId: null, taskRef: decodeURIComponent(r[1]!) };
  if (pathname.startsWith("/api/all-boards/") || pathname.startsWith("/api/boards/")) return { kind: "read_wide", projectId: null, taskRef: null };
  return null;
}

const ready = new WeakSet<Database>();
function ensureTable(db: Database): void {
  if (ready.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS card_actions (
    at INTEGER NOT NULL, task_id TEXT, project_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('write','read_one')),
    UNIQUE (at, task_id, project_id, kind))`);
  db.run("CREATE INDEX IF NOT EXISTS idx_card_actions_at ON card_actions(at)");
  ready.add(db);
}

/** The card behind a full id or an 8-character prefix, with its board. */
function resolveCard(db: Database, ref: string, projectId: string | null): { id: string; projectId: string } | null {
  // A prefix that two cards share names neither.
  const rows = db.query("SELECT id, project_id AS projectId FROM tasks WHERE id = ?1 OR (length(?1) < 36 AND id LIKE ?1 || '%') LIMIT 2").all(ref) as { id: string; projectId: string }[];
  if (rows.length === 1) return rows[0]!;
  return projectId ? { id: ref, projectId } : null;
}

/** Stores one completed card request. Wide reads and failed requests leave no trace. Never throws. */
export function recordCardRequest(db: Database, method: string, pathname: string, status: number, at: number = Date.now()): boolean {
  if (status >= 400) return false;
  const c = classifyCardRequest(method, pathname);
  if (!c || c.kind === "read_wide") return false;
  try {
    ensureTable(db);
    let taskId: string | null = null;
    let projectId = c.projectId;
    if (c.taskRef) {
      const card = resolveCard(db, c.taskRef, c.projectId);
      if (!card) return false;
      taskId = card.id;
      projectId = card.projectId;
    }
    if (!projectId) return false;
    return db.query("INSERT OR IGNORE INTO card_actions (at, task_id, project_id, kind) VALUES (?, ?, ?, ?)").run(at, taskId, projectId, c.kind).changes > 0;
  } catch {
    return false;
  }
}

/** The register from `sinceMs` on, with each board's folder. */
export function readCardActions(db: Database, sinceMs: number): CardAction[] {
  try {
    ensureTable(db);
    return db.query(`SELECT a.at, a.task_id AS taskId, a.project_id AS projectId, p.path AS projectPath, a.kind
      FROM card_actions a LEFT JOIN projects p ON p.id = a.project_id WHERE a.at >= ? ORDER BY a.at`).all(sinceMs) as CardAction[];
  } catch {
    return [];
  }
}

const LOG_LINE = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) \[HTTP\] \S+ (GET|POST|PATCH|PUT|DELETE) (\S+) (\d{3}) /;

/**
 * Fills the register for the days before it existed: the server log's request
 * lines (formatHttpLine) and, older than the log, the cards' own comments
 * (every comment is a write on its card). Idempotent.
 */
export function backfillCardActions(db: Database, opts: { logLines?: Iterable<string>; sinceMs: number }): number {
  let n = 0;
  for (const line of opts.logLines ?? []) {
    const m = LOG_LINE.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1]!);
    if (at >= opts.sinceMs && recordCardRequest(db, m[2]!, m[3]!, Number(m[4]), at)) n++;
  }
  try {
    ensureTable(db);
    const since = new Date(opts.sinceMs).toISOString();
    const r = db.query(`INSERT OR IGNORE INTO card_actions (at, task_id, project_id, kind)
      SELECT CAST(strftime('%s', c.created_at) AS INTEGER) * 1000 + CAST(substr(strftime('%f', c.created_at), 4) AS INTEGER), c.task_id, t.project_id, 'write'
      FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE c.created_at >= ?`).run(since);
    n += r.changes;
  } catch { /* no comments table: only the log */ }
  return n;
}
