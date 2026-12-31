/**
 * A CHAT'S EVIDENCE FOLDER: which one a chat writes into, and its end when the chat is archived.
 *
 * What the person was shown holds a PATH, not a copy, so those files move to the chat's attachments and the
 * stored paths follow them. A file the agent only worked with (a shell command, a read, a write) is not shown
 * and goes to the Trash with the folder.
 */
import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { decodeCol } from "../../shared/message-blob";
import type { MoveToTrash } from "../../scripts/lib/git/trash";
import { cardEvidenceDir, chatEvidenceDir } from "./card-close";

const KEPT_TEXT = new Set([".md", ".markdown", ".txt", ".prompt"]);
/** Files that show other files by naming them: a kept one takes those along. */
const LINKING = new Set([".html", ".htm", ".xhtml", ".svg", ".css", ".md", ".markdown"]);
/** An attribute, a CSS `url()` or `@import`, a `srcset` list, a Markdown link. */
const LINK = /(?:\b(?:src|href|poster|data)\s*=\s*|url\(\s*|@import\s+)(?:"([^"]*)"|'([^']*)'|([^\s"'()<>;]+))|\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')|\]\(<?([^)>\s]+)/gi;
/** Message rows read in one step: the other chats and the server's requests run between two steps. */
const STEP = 500;
/** The same for the writers' own rows, which are read whole. */
const OWN_STEP = 200;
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
  ["plan_version_comments", "media"], ["plan_version_comments", "content"],
  ["ui_state", "value"], ["topics", "browser_state"],
] as const;
const MESSAGE_COLUMNS = ["content", "media", "blocks", "tool_calls"] as const;

interface Cell { table: string; column: string; rowid: number; value: string }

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

const breathe = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

/**
 * Every stored value that names a file of this chat. The messages are the large table and this runs inside the
 * server: they are read in steps, and of the other chats only what was written since this one exists.
 */
async function cellsNaming(db: Database, topicId: string): Promise<Cell[]> {
  const columns = (table: string): Set<string> => new Set((db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  const like = `%chat-evidence%${topicId}%`;
  const cells: Cell[] = [];
  const add = (table: string, column: string, rows: Record<string, unknown>[]): void => {
    for (const r of rows) {
      const value = decodeCol(r[column]);
      if (value?.includes(topicId)) cells.push({ table, column, rowid: r.rowid as number, value });
    }
  };
  for (const [table, column] of PLAIN_COLUMNS) {
    if (!columns(table).has(column)) continue;
    add(table, column, db.query(`SELECT rowid AS rowid, ${column} FROM ${table} WHERE ${column} LIKE ?`).all(like) as Record<string, unknown>[]);
  }

  const stored = columns("messages");
  const whole = MESSAGE_COLUMNS.filter((c) => stored.has(c));
  if (whole.length === 0) return cells;
  // A packed column cannot be searched by SQL: the writers' own rows are read whole.
  const keys = sessionsWritingInto(db, topicId);
  const marks = keys.map(() => "?").join(",") || "NULL";
  const own = (db.query(`SELECT rowid AS rowid FROM messages WHERE session_key IN (${marks})`).all(...keys) as { rowid: number }[]).map((r) => r.rowid);
  for (let at = 0; at < own.length; at += OWN_STEP) {
    const step = own.slice(at, at + OWN_STEP);
    const rows = db.query(`SELECT rowid AS rowid, ${whole.join(", ")} FROM messages WHERE rowid IN (${step.map(() => "?").join(",")})`)
      .all(...step) as Record<string, unknown>[];
    for (const column of whole) add("messages", column, rows);
    await breathe();
  }

  // Any other chat, by its plain text. A row older than this chat cannot name its folder.
  const plain = whole.filter((c) => c === "content" || c === "media");
  if (plain.length === 0) return cells;
  const born = (db.query("SELECT created_at AS at FROM topics WHERE id = ?").get(topicId) as { at: string | null } | null)?.at ?? "";
  // The day alone, so two ways of writing a date still compare; `+rowid` keeps SQLite on the timestamp index.
  const since = /^\d{4}-\d{2}-\d{2}/.exec(born)?.[0] ?? "";
  const first = (db.query("SELECT MIN(+rowid) AS n FROM messages WHERE timestamp >= ?").get(since) as { n: number | null }).n;
  if (first === null) return cells;
  const last = (db.query("SELECT MAX(rowid) AS n FROM messages").get() as { n: number }).n;
  const search = db.query(`SELECT rowid AS rowid, ${plain.join(", ")} FROM messages WHERE rowid >= ? AND rowid < ? AND timestamp >= ? ` +
    `AND session_key NOT IN (${marks}) AND (${plain.map((c) => `${c} LIKE ?`).join(" OR ")})`);
  for (let at = first; at <= last; at += STEP) {
    const rows = search.all(at, at + STEP, since, ...keys, ...plain.map(() => like)) as Record<string, unknown>[];
    for (const column of plain) add("messages", column, rows);
    await breathe();
  }
  return cells;
}

/** The file of the folder a link points at, or null for a link that leaves it. */
function linked(ref: string, from: string, dir: string, topicId: string): string | null {
  let text = ref.trim();
  try { text = decodeURIComponent(text); } catch { /* a stray `%` is part of the name */ }
  text = text.replaceAll("\\", "/");
  const marker = `chat-evidence/${topicId}/`;
  const at = text.indexOf(marker);
  if (at >= 0) return join(dir, text.slice(at + marker.length).split(/[?#]/)[0]!);
  const path = text.split(/[?#]/)[0]!;
  return path === "" || /^[a-z][a-z0-9+.-]+:/i.test(path) ? null : resolve(dirname(from), path);
}

/** `kept`, and every file of the folder they show, directly or through another one. */
function withLinked(kept: string[], files: string[], dir: string, topicId: string): string[] {
  const present = new Set(files);
  const all = new Set(kept);
  // A set grows while it is walked: what a linked file links is followed too.
  for (const file of all) {
    if (!LINKING.has(extname(file).toLowerCase())) continue;
    for (const [, ...groups] of readFileSync(file, "utf8").matchAll(LINK)) {
      const list = groups[3] ?? groups[4];
      const refs = list !== undefined ? list.split(",").map((entry) => entry.trim().split(/\s+/)[0]!) : [groups[0] ?? groups[1] ?? groups[2] ?? groups[5] ?? ""];
      for (const ref of refs) {
        const target = linked(ref, file, dir, topicId);
        if (target && present.has(target)) all.add(target);
      }
    }
  }
  return [...all];
}

/** A kept page that names the folder by its full path follows the files. A file that is not UTF-8 stays as it is. */
function follow(file: string, moves: [string, string][]): void {
  const bytes = readFileSync(file);
  const was = bytes.toString("utf8");
  const now = moves.reduce((text, [from, into]) => text.replaceAll(from, () => into), was);
  if (now !== was && Buffer.from(was, "utf8").equals(bytes)) writeFileSync(file, now);
}

/** Null when the folder is gone (or never existed), else why it stays. */
export async function removeChatEvidence(o: {
  db: Database;
  topicId: string;
  dir: string;
  attachmentsDir: string;
  trash: MoveToTrash;
  /** Why the folder is the chat's again, asked once the search, which yields, is over. */
  taken?: () => string | null;
}): Promise<string | null> {
  if (!existsSync(o.dir)) return null;
  const files = filesUnder(o.dir);
  const cells = files.length > 0 ? await cellsNaming(o.db, o.topicId) : [];
  const why = o.taken?.();
  if (why) return why;
  const shown = cells.map((c) => (c.column === "blocks" || c.column === "tool_calls" ? shownInJson(c.value) : c.value));
  const relOf = (file: string): string => relative(o.dir, file).replaceAll("\\", "/");
  const named = files.filter((file) =>
    KEPT_TEXT.has(extname(file).toLowerCase()) || spellings("chat-evidence", o.topicId, relOf(file)).some((n) => shown.some((text) => text.includes(n))));

  const moves: [string, string][] = [];
  const copied: string[] = [];
  for (const file of withLinked(named, files, o.dir, o.topicId)) {
    const rel = relOf(file);
    const to = join(o.attachmentsDir, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(file, to);
    copied.push(to);
    const into = spellings("chat-attachments", o.topicId, rel);
    spellings("chat-evidence", o.topicId, rel).forEach((n, i) => moves.push([n, into[i]!]));
  }
  // The longest first: `a.js` is also the start of `a.json`.
  moves.sort((a, b) => b[0].length - a[0].length);
  for (const file of copied) if (LINKING.has(extname(file).toLowerCase())) follow(file, moves);

  o.db.transaction(() => {
    for (const c of cells) {
      // Read again: the search yielded, and the row may have been written since.
      const row = o.db.query(`SELECT ${c.column} AS value FROM ${c.table} WHERE rowid = ?`).get(c.rowid) as { value: unknown } | null;
      const was = decodeCol(row?.value);
      if (was === null) continue;
      const now = moves.reduce((text, [from, into]) => text.replaceAll(from, () => into), was);
      if (now === was) continue;
      // A packed value stays packed: readers that search the plain text must not start seeing it.
      const value = row!.value instanceof Uint8Array ? Bun.zstdCompressSync(Buffer.from(now, "utf8"), { level: 3 }) : now;
      o.db.query(`UPDATE ${c.table} SET ${c.column} = ? WHERE rowid = ?`).run(value, c.rowid);
    }
  })();

  const gone = await o.trash(o.dir, {}).catch((err: Error) => ({ ok: false, error: err.message }));
  return !gone.ok || existsSync(o.dir) ? `Cestino: ${gone.error ?? "la cartella è ancora lì"}` : null;
}
