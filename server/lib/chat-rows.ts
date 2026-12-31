/**
 * Which rows of the database die with a chat, and which survive it.
 *
 * "Delete forever" removes the first ones and reads the second ones, ALL of
 * them, to learn who else names a file. The tables are asked to the database,
 * never listed by hand: a table born tomorrow is read whole until someone says
 * which of its rows belong to a chat, so forgetting it keeps files, never loses
 * them.
 *
 * Same rules in `native/server-chat-api/src/deletion/tables.rs`.
 */
import type { Database } from "bun:sqlite";
// The watch writes a row for every row written: `.changes` must not count it.
import "../../scripts/lib/db/sqlite-changes";

/** Tables holding rows of one chat, keyed by its session key. */
export const BY_SESSION_KEY = [
  "messages", "active_branches", "activity_log", "agent_sessions", "card_outcome_told", "channel_recalls",
  "chat_move_grants", "chat_tool_limits", "chat_forks", "claude_code_sessions", "codex_sessions", "muse_sessions",
  "provider_sessions", "compaction_markers", "engine_session_log", "heartbeats", "mentions", "owed_answers",
  "local_waits", "pr_waits", "resend_counts", "session_context", "command_runs",
];

/** The same, keyed by topic id. */
export const BY_TOPIC_ID = [
  "agent_assignments", "chat_close_declarations", "compaction_markers", "memory", "open_questions", "system_chats",
  "topic_context_files", "topic_disabled_sources", "topic_goals", "topic_pinned_messages", "unread",
];

const OWN_SUBAGENTS = "SELECT id FROM subagents WHERE parent_session_key = $key OR session_key = $key";
const NOT_OWN_SUBAGENT = `subagent_id NOT IN (${OWN_SUBAGENTS})`;

/** The rows of the chat that no `session_key` or `topic_id` column alone tells apart: what survives. */
const SURVIVING: Record<string, string> = {
  message_tool_outputs: "NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = t.message_id AND m.session_key = $key)",
  chat_forks: "parent_topic_id IS NOT $id",
  topic_goal_steps: "goal_id NOT IN (SELECT id FROM topic_goals WHERE topic_id = $id)",
  topics: "id IS NOT $id",
  ui_state: "instr(key, $id) = 0",
  subagents: "parent_session_key IS NOT $key AND session_key IS NOT $key",
  subagent_reported_turns: NOT_OWN_SUBAGENT,
  subagent_started_turns: NOT_OWN_SUBAGENT,
  subagent_remote_spend: NOT_OWN_SUBAGENT,
  subagent_cap_raise: "parent_session_key IS NOT $key",
  handoffs: "from_session IS NOT $key AND to_session IS NOT $key",
  chat_close_handoffs: "from_topic_id IS NOT $id AND to_topic_id IS NOT $id",
  usage_records: "session_key IS NOT $key",
  mail_waits: "NOT (owner_kind IS 'chat' AND owner_id IS $key)",
  topic_links: "source_id IS NOT $id AND target_id IS NOT $id",
  notification_log: "target_id IS NOT $id AND target_id IS NOT $key",
  share_links: "NOT (resource_type IS 'topic' AND resource_id IS $id)",
  retirements: "ref_id IS NOT $id",
};

/**
 * Columns of a dying row that speak for something that stays. A sub-agent's row
 * names its parent, so it goes with it, but the chat born of it lives on, and its
 * working folder may be written nowhere else.
 */
const KEPT_COLUMNS: ReadonlyArray<{ name: string; columns: string; where: string }> = [
  { name: "subagents", columns: "cwd", where: "parent_session_key IS $key AND session_key IS NOT NULL AND session_key IS NOT $key" },
];

/** The deletion's own bookkeeping: nothing in it is anybody naming a file. */
const BOOKKEEPING = new Set(["chat_deletion_watch", "chat_deletion_touched", "deleted_chats"]);

export interface SurvivingTable {
  name: string;
  /** False for a `WITHOUT ROWID` table: it cannot be paged or watched by row. */
  byRow: boolean;
  /** `SELECT` of the rows that outlive the chat; `$key` is its session key, `$id` its topic id. */
  sql: string;
}

/** Every table that can hold text, the search indexes apart (they copy rows read here). */
export function survivingTables(db: Database): SurvivingTable[] {
  const tables = db.query(
    "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' ORDER BY name",
  ).all() as Array<{ name: string; wr: number }>;
  return tables.filter((t) => !BOOKKEEPING.has(t.name)).flatMap(({ name, wr }) => {
    const byRow = !wr;
    const select = (columns: string, rule: string) =>
      ({ name, byRow, sql: `SELECT ${byRow ? "t.rowid AS _row, " : ""}${columns} FROM "${name}" AS t WHERE ${rule}` });
    const where = [
      ...(BY_SESSION_KEY.includes(name) ? ["session_key IS NOT $key"] : []),
      ...(BY_TOPIC_ID.includes(name) ? ["topic_id IS NOT $id"] : []),
      ...(SURVIVING[name] ? [SURVIVING[name]] : []),
    ];
    return [
      select("t.*", where.join(" AND ") || "1"),
      ...KEPT_COLUMNS.filter((o) => o.name === name).map((o) => select(o.columns, o.where)),
    ];
  });
}

function dropWatchTriggers(db: Database): void {
  const triggers = db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_cdw_%'").all() as Array<{ name: string }>;
  for (const { name } of triggers) db.run(`DROP TRIGGER IF EXISTS "${name}"`);
}

/**
 * From here to `endWatch`, triggers record every row written in any table, so a
 * file named meanwhile is seen. They exist only while a deletion runs, and they
 * are persistent, not TEMP: a write from any connection or process is seen.
 */
export function beginWatch(db: Database): number {
  return db.transaction(() => {
    db.run("DELETE FROM chat_deletion_watch WHERE started_at < ?", [new Date(Date.now() - 3_600_000).toISOString()]);
    const id = Number(db.run("INSERT INTO chat_deletion_watch (started_at) VALUES (?)", [new Date().toISOString()]).lastInsertRowid);
    for (const { name, byRow } of survivingTables(db)) {
      if (!byRow) continue;
      for (const [suffix, event] of [["i", "INSERT"], ["u", "UPDATE"]]) {
        db.run(`CREATE TRIGGER IF NOT EXISTS "trg_cdw_${name}_${suffix}" AFTER ${event} ON "${name}"
          WHEN EXISTS (SELECT 1 FROM chat_deletion_watch) BEGIN
            INSERT INTO chat_deletion_touched (tbl, row_id) VALUES ('${name}', NEW.rowid);
          END`);
      }
    }
    return id;
  })();
}

export function endWatch(db: Database, id: number): void {
  db.transaction(() => {
    db.run("DELETE FROM chat_deletion_watch WHERE id = ?", [id]);
    if (db.query("SELECT 1 FROM chat_deletion_watch LIMIT 1").get()) return;
    dropWatchTriggers(db);
    db.run("DELETE FROM chat_deletion_touched");
  })();
}

/**
 * At boot: a server that died half way left its watch on. A deletion still
 * running elsewhere finds its watch gone and keeps every file (`chat-files.ts`).
 */
export function clearWatches(db: Database): void {
  db.transaction(() => {
    dropWatchTriggers(db);
    db.run("DELETE FROM chat_deletion_watch");
    db.run("DELETE FROM chat_deletion_touched");
  })();
}
