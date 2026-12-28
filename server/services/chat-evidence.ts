/**
 * A CHAT'S EVIDENCE FOLDER: which one a chat writes into, and its end when the chat is archived.
 *
 * What the person was shown holds a PATH, not a copy, so those files move to the chat's attachments and the
 * stored paths follow them. A file the agent only worked with (a shell command, a read, a write) is not shown
 * and goes to the Trash with the folder.
 */
import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { decodeCol } from "../../shared/message-blob";
import type { MoveToTrash } from "../lib/trash";
import { cardEvidenceDir, chatEvidenceDir } from "./card-close";

const KEPT_TEXT = new Set([".md", ".markdown", ".txt", ".prompt"]);
/** The tools whose arguments and answer the person sees as pictures or files. */
const SHOWING_TOOL = /open_browser_pane|ask_user_question|AskUserQuestion|comment_task|update_task|_view\b/;
/** A chain of sub-agents longer than this is a broken registry. */
const MAX_DEPTH = 8;

/** The chat that launched this one, through `spawn_agent`. A chat moved under a parent by hand is its own. */
const LAUNCHER_SQL =
  "SELECT t.id AS id, t.session_key AS sessionKey FROM subagents s JOIN topics t ON t.session_key = s.parent_session_key " +
  "WHERE s.session_key = ? AND s.adopted_at IS NULL LIMIT 1";

/** The open card this chat works on, as its agent or as one of its attempts. */
const CARD_SQL =
  "SELECT k.id AS id FROM tasks k WHERE k.status != 'done' AND k.archived = 0 AND (k.assigned_topic_id = ?1 " +
  "OR k.id IN (SELECT task_id FROM task_attempts WHERE topic_id = ?1)) LIMIT 1";

/**
 * Where this chat puts its evidence: the folder of the chat that launched it, and for a card's chat the card's
 * own folder, which the kickoff already names.
 */
export function evidenceFolderOfChat(db: Database, topic: { id: string; sessionKey: string }): string {
  let owner = { id: topic.id, sessionKey: topic.sessionKey };
  try {
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const up = db.query(LAUNCHER_SQL).get(owner.sessionKey) as { id: string; sessionKey: string } | null;
      if (!up) break;
      owner = up;
    }
    const card = db.query(CARD_SQL).get(owner.id) as { id: string } | null;
    if (card) return cardEvidenceDir(card.id);
  } catch (err) {
    console.warn("[chat-evidence] owner not read", err);
  }
  return chatEvidenceDir(owner.id);
}

/** What a sub-agent without the chat's context is told about the launcher's folder. */
export const subagentEvidenceLine = (dir: string): string =>
  `EVIDENCE FOLDER: screenshots, comparisons, frames and temporary files go in ${dir} (create it).`;

/** The chat's session and those of every sub-agent that writes into its folder. */
export function sessionsWritingInto(db: Database, topicId: string): string[] {
  return (db.query(
    "WITH RECURSIVE writers(k) AS (SELECT session_key FROM topics WHERE id = ? " +
    "UNION SELECT s.session_key FROM subagents s JOIN writers w ON s.parent_session_key = w.k " +
    "WHERE s.session_key IS NOT NULL AND s.adopted_at IS NULL) SELECT k FROM writers",
  ).all(topicId) as { k: string }[]).map((r) => r.k);
}

/** Every column outside `messages` where a shown path is stored. Plain text in all of them. */
const PLAIN_COLUMNS = [
  ["tasks", "preview_image"], ["tasks", "preview_rejected"], ["tasks", "description"], ["tasks", "delivery_summary"],
  ["task_comments", "media"], ["task_comments", "content"], ["open_questions", "options_json"],
  ["ui_state", "value"], ["topics", "browser_state"],
] as const;
const MESSAGE_COLUMNS = ["content", "media", "blocks", "tool_calls"] as const;

interface Cell { table: string; column: string; rowid: number; value: string; was: string; blob: boolean }

/** The text of a `blocks` or `tool_calls` value that the person sees. */
function shownInJson(value: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return value; }
  if (!Array.isArray(parsed)) return value;
  return parsed.map((item) => {
    const block = item as { kind?: string; toolCall?: unknown; name?: unknown };
    if (block?.kind === "thinking") return "";
    const call = (block?.kind === "tool" ? block.toolCall : typeof block?.name === "string" ? block : null) as { name?: unknown } | null;
    if (call && !SHOWING_TOOL.test(String(call.name))) return "";
    return JSON.stringify(item);
  }).join("\n");
}

/** The ways a path under `<kind>/<id>/` is written: plain, Windows, inside JSON, and in a URL. */
function spellings(kind: string, topicId: string, rel: string): string[] {
  const path = `${kind}/${topicId}/${rel}`;
  const windows = path.replaceAll("/", "\\");
  return [...new Set([path, windows, JSON.stringify(windows).slice(1, -1), encodeURI(path), encodeURIComponent(path)])];
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? filesUnder(path) : e.isFile() ? [path] : [];
  });
}

function cellsNaming(db: Database, topicId: string): Cell[] {
  const has = (table: string, column: string): boolean =>
    (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  const like = `%chat-evidence%${topicId}%`;
  const cells: Cell[] = [];
  const add = (table: string, column: string, rows: { rowid: number; value: unknown }[]): void => {
    for (const r of rows) {
      const blob = r.value instanceof Uint8Array;
      const value = decodeCol(r.value);
      if (value?.includes(topicId)) cells.push({ table, column, rowid: r.rowid, value, was: value, blob });
    }
  };
  for (const [table, column] of PLAIN_COLUMNS) {
    if (!has(table, column)) continue;
    add(table, column, db.query(`SELECT rowid AS rowid, ${column} AS value FROM ${table} WHERE ${column} LIKE ?`).all(like) as { rowid: number; value: unknown }[]);
  }
  // A packed column cannot be searched by SQL: the writers' own rows are read whole, any other chat by its plain text.
  const keys = sessionsWritingInto(db, topicId);
  const marks = keys.map(() => "?").join(",") || "NULL";
  for (const column of MESSAGE_COLUMNS) {
    if (!has("messages", column)) continue;
    const elsewhere = column === "content" || column === "media" ? ` OR ${column} LIKE ?` : "";
    add("messages", column, db.query(`SELECT rowid AS rowid, ${column} AS value FROM messages WHERE session_key IN (${marks})${elsewhere}`)
      .all(...keys, ...(elsewhere ? [like] : [])) as { rowid: number; value: unknown }[]);
  }
  return cells;
}

/** Null when the folder is gone (or never existed), else why it stays. */
export async function removeChatEvidence(o: {
  db: Database;
  topicId: string;
  dir: string;
  attachmentsDir: string;
  trash: MoveToTrash;
}): Promise<string | null> {
  if (!existsSync(o.dir)) return null;
  const files = filesUnder(o.dir);
  const cells = files.length > 0 ? cellsNaming(o.db, o.topicId) : [];
  const shown = cells.map((c) => (c.column === "blocks" || c.column === "tool_calls" ? shownInJson(c.value) : c.value));

  for (const file of files) {
    const rel = relative(o.dir, file).replaceAll("\\", "/");
    const from = spellings("chat-evidence", o.topicId, rel);
    if (!KEPT_TEXT.has(extname(file).toLowerCase()) && !shown.some((text) => from.some((n) => text.includes(n)))) continue;
    const to = join(o.attachmentsDir, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file, to);
    const into = spellings("chat-attachments", o.topicId, rel);
    for (const c of cells) from.forEach((n, i) => { c.value = c.value.replaceAll(n, into[i]!); });
  }
  o.db.transaction(() => {
    for (const c of cells) {
      if (c.value === c.was) continue;
      // A packed value stays packed: readers that search the plain text must not start seeing it.
      const stored = c.blob ? Bun.zstdCompressSync(Buffer.from(c.value, "utf8"), { level: 3 }) : c.value;
      o.db.query(`UPDATE ${c.table} SET ${c.column} = ? WHERE rowid = ?`).run(stored, c.rowid);
    }
  })();

  const gone = await o.trash(o.dir, {}).catch((err: Error) => ({ ok: false, error: err.message }));
  return !gone.ok || existsSync(o.dir) ? `Cestino: ${gone.error ?? "la cartella è ancora lì"}` : null;
}
