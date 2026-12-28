/**
 * The files of one chat (attachments, voice notes, screenshots, documents it
 * wrote), and which of them somebody else also names.
 *
 * NAMING A FILE DOES NOT MAKE IT THE CHAT'S. Its own are only: what was attached
 * to its messages, its context folder, its screenshots, and what a write call of
 * its own CREATED, as the call's result proves: rewriting a file that was there
 * makes nothing its own. A download, a cited logo or another chat's photo are
 * never candidates. Any of its own that somebody else names, itself or its
 * folder (`chat-mentions.ts`), stays. In doubt the file stays.
 */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { Claims } from "./chat-mentions";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodeCol } from "../../shared/message-blob";

export interface ChatFileRoots {
  uploadsDir: string;
  contextDir: string;
  mediaDirs: string[];
}

export interface ChatFilesInput {
  topicId: string;
  sessionKey: string;
  /** The browser context of the chat: agent screenshots carry it in their name. */
  browserContextId: string | null;
}

export interface ChatFiles {
  /** Only this chat uses them. */
  own: string[];
  /** Another chat or a card uses them too: they stay. */
  shared: string[];
}

export interface ChatScan extends ChatFiles {
  /**
   * Reads again the rows written or changed since the watch of the deletion
   * began (`chat_deletion_touched`) and says which of `own` are now named.
   */
  recheck(): ReadonlySet<string>;
}

interface MessageRow {
  rowid: number;
  role: string;
  content: unknown;
  media: unknown;
  blocks: unknown;
  tool_calls: unknown;
}

const PAGE = 50;
/** How long the scan holds the event loop before it lets the server answer. */
const SLICE_MS = 15;
/**
 * The write calls whose result says the file was not there before. Codex's `add`
 * says nothing of the kind, so what it writes stays.
 */
const CREATED: ReadonlyMap<string, RegExp> = new Map([
  ["Write", /^File created successfully at:/],
  ["write_file", /^creato /], // allow-italian: the native runtime's own words
]);
const ATTACHED = /\[(?:Attached file|Voice message):\s*([^\]\n]+)\]/g;

const inside = (path: string, dir: string): boolean => {
  const rel = relative(dir, path);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const text = (value: unknown): string => {
  if (value == null) return "";
  return decodeCol(value as string) ?? "";
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The absolute path a message or a call gives, or null for a relative one (it cannot be told apart). */
function absolutePath(value: unknown, uploadsDir: string): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (path.startsWith("/uploads/")) return resolve(uploadsDir, path.slice("/uploads/".length));
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? resolve(path) : null;
}

/** Every tool call inside a stored `tool_calls` or `blocks` column. */
function toolCallsOf(json: string): Array<Record<string, unknown>> {
  if (!json) return [];
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (v && typeof v === "object" && "toolCall" in v ? (v as { toolCall: unknown }).toolCall : v))
    .filter((v): v is Record<string, unknown> => !!v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string");
}

/** The files this row makes the chat's own. */
function ownedByRow(row: MessageRow, roots: ChatFileRoots, into: Set<string>): void {
  if (row.role === "user") {
    // Attachments and voice notes: only what was uploaded, never a path quoted from elsewhere.
    for (const m of `${text(row.content)}\n${text(row.media)}`.matchAll(ATTACHED)) {
      const path = absolutePath(m[1], roots.uploadsDir);
      if (path && inside(path, resolve(roots.uploadsDir))) into.add(path);
    }
  }
  for (const call of [...toolCallsOf(text(row.tool_calls)), ...toolCallsOf(text(row.blocks))]) {
    const name = call.name as string;
    if (call.status === "error" || call.error) continue;
    const proof = CREATED.get(name);
    if (proof) {
      if (typeof call.result !== "string" || !proof.test(call.result)) continue;
      const args = (call.args ?? {}) as Record<string, unknown>;
      const path = absolutePath(args.file_path ?? args.path, roots.uploadsDir);
      if (path) into.add(path);
    } else if (name.includes("browser") && typeof call.result === "string") {
      // A screenshot of its own browser calls, when the browser is shared and the name says nothing.
      for (const m of call.result.matchAll(/screenshot_path\\*"\s*:\s*\\*"([^"\\]+)/g)) {
        const path = absolutePath(m[1], roots.uploadsDir);
        if (path && roots.mediaDirs.some((dir) => inside(path, resolve(dir, "agent-screenshots")))) into.add(path);
      }
    }
  }
}

function filesUnder(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries.flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

/** A regular file (or link) really inside an owned folder: a symlinked folder must not lead out of it. */
function removable(path: string, owned: readonly string[]): boolean {
  if (!owned.some((root) => inside(path, root))) return false;
  try {
    const st = lstatSync(path);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    const parent = realpathSync(resolve(path, ".."));
    return owned.some((root) => {
      if (!existsSync(root)) return false;
      const real = realpathSync(root);
      return parent === real || inside(parent, real);
    });
  } catch {
    return false;
  }
}

/** Lets the server answer between slices: the scan of a large database takes many seconds. */
function breather(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < SLICE_MS) return;
    await new Promise<void>((done) => setImmediate(done));
    since = performance.now();
  };
}

/**
 * Where, besides the messages, a chat or a card can name a file. `$key` is the
 * chat's session key, `$id` its topic id. `touched` is the table whose watch
 * triggers cover the rows of the query (migration `delete-chat-watch`).
 */
const ELSEWHERE: ReadonlyArray<{ touched: string; sql: string }> = [
  { touched: "messages", sql: "SELECT rowid AS _row, content, media, blocks, tool_calls FROM messages WHERE session_key != $key" },
  // The long output of a tool is not in its message (`tool-output-store.ts`).
  {
    touched: "message_tool_outputs",
    sql: `SELECT rowid AS _row, body FROM message_tool_outputs AS o
          WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = o.message_id AND m.session_key = $key)`,
  },
  { touched: "tasks", sql: "SELECT rowid AS _row, * FROM tasks WHERE 1" },
  { touched: "task_comments", sql: "SELECT rowid AS _row, * FROM task_comments WHERE 1" },
  { touched: "task_attempts", sql: "SELECT rowid AS _row, * FROM task_attempts WHERE topic_id IS NOT $id" },
  { touched: "topic_context_files", sql: "SELECT rowid AS _row, * FROM topic_context_files WHERE topic_id != $id" },
  { touched: "scheduled_jobs", sql: "SELECT rowid AS _row, * FROM scheduled_jobs WHERE 1" },
  { touched: "board_memory", sql: "SELECT rowid AS _row, * FROM board_memory WHERE 1" },
  { touched: "topic_goals", sql: "SELECT rowid AS _row, * FROM topic_goals WHERE topic_id != $id" },
  {
    touched: "topic_goal_steps",
    sql: "SELECT rowid AS _row, * FROM topic_goal_steps WHERE goal_id NOT IN (SELECT id FROM topic_goals WHERE topic_id = $id)",
  },
  { touched: "ui_state", sql: "SELECT rowid AS _row, key, value FROM ui_state WHERE instr(key, $id) = 0" },
  { touched: "memory", sql: "SELECT rowid AS _row, content FROM memory WHERE topic_id != $id" },
  { touched: "topics", sql: "SELECT rowid AS _row, system_prompt FROM topics WHERE id != $id" },
];

export async function collectChatFiles(db: Database, roots: ChatFileRoots, chat: ChatFilesInput): Promise<ChatScan> {
  const owned = [...new Set([roots.uploadsDir, roots.contextDir, ...roots.mediaDirs].map((r) => resolve(r)))];
  const found = new Set<string>();
  const breathe = breather();

  const mine = db.query(
    "SELECT rowid, role, content, media, blocks, tool_calls FROM messages WHERE session_key = ? AND rowid > ? ORDER BY rowid LIMIT ?",
  );
  for (let after = 0; ;) {
    const rows = mine.all(chat.sessionKey, after, PAGE) as MessageRow[];
    if (rows.length === 0) break;
    for (const row of rows) {
      ownedByRow(row, roots, found);
      await breathe();
    }
    after = rows[rows.length - 1]!.rowid;
  }

  for (const file of filesUnder(join(roots.contextDir, chat.topicId))) found.add(resolve(file));
  const previewShot = `chat-${chat.topicId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12)}.png`;
  const context = chat.browserContextId?.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40);
  for (const dir of roots.mediaDirs) {
    const preview = join(dir, previewShot);
    if (existsSync(preview)) found.add(resolve(preview));
    if (!context) continue;
    // `writeAgentScreenshot`: <ms>-<context>-<random>.<ext>
    const shot = new RegExp(`^\\d+-${escape(context)}-[a-z0-9]{1,6}\\.(jpg|png)$`);
    for (const file of filesUnder(join(dir, "agent-screenshots"))) if (shot.test(basename(file))) found.add(resolve(file));
  }

  const candidates = [...found].filter((p) => removable(p, owned));
  const claims = new Claims(candidates, owned);
  const named = { $key: chat.sessionKey, $id: chat.topicId };
  /** Only the names a query uses can be bound to it. */
  const bound = (sql: string, more: Record<string, string | number>) => ({
    ...(sql.includes("$key") && { $key: named.$key }),
    ...(sql.includes("$id") && { $id: named.$id }),
    ...more,
  });
  const claim = (row: Record<string, unknown>) => {
    for (const value of Object.values(row)) if (typeof value !== "number") claims.read(text(value));
  };

  // Who else names them: their tool results count, a file another chat made is often named nowhere else.
  for (const { sql } of ELSEWHERE) {
    const page = db.query(`${sql} AND rowid > $after ORDER BY rowid LIMIT ${PAGE}`);
    for (let after = 0; claims.open;) {
      const rows = page.all(bound(sql, { $after: after })) as Array<Record<string, unknown> & { _row: number }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        claim(row);
        await breathe();
      }
      after = rows[rows.length - 1]!._row;
    }
  }

  let mark = 0;
  /** Synchronous: nothing may be written between this reading and the removal that follows it. */
  const recheck = (): ReadonlySet<string> => {
    const last = (db.query("SELECT COALESCE(MAX(seq), 0) AS n FROM chat_deletion_touched").get() as { n: number }).n;
    if (last > mark) {
      for (const { touched, sql } of ELSEWHERE) {
        const changed = `${sql} AND rowid IN (SELECT row_id FROM chat_deletion_touched WHERE tbl = '${touched}' AND seq > $mark)`;
        for (const row of db.query(changed).all(bound(sql, { $mark: mark })) as Array<Record<string, unknown>>) claim(row);
      }
      mark = last;
    }
    return claims.shared;
  };

  return { own: candidates.filter((p) => !claims.shared.has(p)), shared: [...claims.shared], recheck };
}
