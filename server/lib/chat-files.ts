/**
 * The files of one chat (attachments, voice notes, screenshots, documents it
 * wrote), and which of them somebody else also names.
 *
 * NAMING A FILE DOES NOT MAKE IT THE CHAT'S. Its own are only: what was attached
 * to its messages, its context folder, its screenshots, and what a write call of
 * its own created. A download, a cited logo or another chat's photo are never
 * candidates. Any of its own that another chat or a card names stays.
 */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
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
/** A name shorter than this says nothing: only the full path counts as a mention. */
const DISTINCTIVE_NAME = 8;
/** The calls that create a file: Claude, the native runtime and Codex (`add`). */
const WRITE_TOOLS = new Set(["Write", "write", "write_file"]);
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
    if (WRITE_TOOLS.has(name)) {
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

/** The ways somebody can name a file: its name, or every path form of a name too short to mean anything. */
function mentionsOf(path: string, roots: ChatFileRoots): string[] {
  const name = basename(path);
  if (name.length >= DISTINCTIVE_NAME) return [name];
  const forms = [path];
  const home = homedir();
  if (inside(path, home)) forms.push(`~${path.slice(home.length)}`);
  const uploads = resolve(roots.uploadsDir);
  if (inside(path, uploads)) forms.push(`/uploads/${relative(uploads, path)}`);
  return forms;
}

/** Where, besides the messages, a chat or a card can name a file. */
const ELSEWHERE: ReadonlyArray<{ table: string; where?: string; byTopic?: true }> = [
  { table: "tasks" },
  { table: "task_comments" },
  { table: "task_attempts", where: "topic_id IS NOT ?", byTopic: true },
  { table: "topic_context_files", where: "topic_id != ?", byTopic: true },
  { table: "scheduled_jobs" },
  { table: "board_memory" },
];

export async function collectChatFiles(db: Database, roots: ChatFileRoots, chat: ChatFilesInput): Promise<ChatFiles> {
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
  if (candidates.length === 0) return { own: [], shared: [] };

  // Who else names them: their tool results count, a file another chat made is often named nowhere else.
  const needles = new Map(candidates.map((p) => [p, mentionsOf(p, roots)]));
  const shared = new Set<string>();
  const claim = (row: Record<string, unknown>) => {
    const haystack = Object.values(row).map((v) => (typeof v === "number" ? "" : text(v))).join("\n");
    for (const [path, forms] of needles) {
      if (forms.some((f) => haystack.includes(f))) { shared.add(path); needles.delete(path); }
    }
  };
  const scan = async (sql: string, params: string[]) => {
    const page = db.query(sql);
    for (let after = 0; needles.size > 0;) {
      const rows = page.all(...params, after, PAGE) as Array<Record<string, unknown> & { _row: number }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        claim(row);
        await breathe();
      }
      after = rows[rows.length - 1]!._row;
    }
  };
  await scan(
    "SELECT rowid AS _row, content, media, blocks, tool_calls FROM messages WHERE session_key != ? AND rowid > ? ORDER BY rowid LIMIT ?",
    [chat.sessionKey],
  );
  // The long output of a tool is not in its message (`tool-output-store.ts`).
  await scan(
    `SELECT rowid AS _row, body FROM message_tool_outputs AS o
     WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = o.message_id AND m.session_key = ?) AND rowid > ? ORDER BY rowid LIMIT ?`,
    [chat.sessionKey],
  );
  for (const { table, where, byTopic } of ELSEWHERE) {
    await scan(
      `SELECT rowid AS _row, * FROM ${table} WHERE ${where ? `${where} AND ` : ""}rowid > ? ORDER BY rowid LIMIT ?`,
      byTopic ? [chat.topicId] : [],
    );
  }

  return { own: candidates.filter((p) => !shared.has(p)), shared: [...shared] };
}
