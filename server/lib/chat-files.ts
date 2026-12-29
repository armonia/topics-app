/**
 * The files of one chat (attachments, voice notes, screenshots, documents it
 * wrote), and which of them somebody else also names.
 *
 * NAMING A FILE DOES NOT MAKE IT THE CHAT'S. Its own are only: what was attached
 * to its messages, its context and evidence folders, its screenshots, and what a write call of
 * its own CREATED, as the call's result proves: rewriting a file that was there
 * makes nothing its own. A download, a cited logo or another chat's photo are
 * never candidates. Any of its own that somebody else names, itself or its
 * folder (`chat-mentions.ts`), stays. So does one under a project's or another
 * chat's folder, and one the machine starts on its own. In doubt the file stays.
 */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { Claims } from "./chat-mentions";
import { survivingTables } from "./chat-rows";
import { channelJobTexts, startupTexts } from "./startup-items";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { decodeCol } from "../../shared/message-blob";

export interface ChatFileRoots {
  uploadsDir: string;
  contextDir: string;
  mediaDirs: string[];
  /** The person's LaunchAgents. */
  startupDir: string;
  /** The home of the channel engine, where its scheduled jobs are. */
  channelsHome: string;
}

/** Folders of `media/` with one folder per chat: its evidence, and where that goes when the chat is archived (`card-close.ts`). */
const evidenceRoots = (roots: ChatFileRoots): string[] =>
  roots.mediaDirs.flatMap((dir) => ["chat-evidence", "chat-attachments"].map((name) => resolve(dir, name)));

/** The folders that are the chat's alone: every file in them is its own. */
export const chatFolders = (roots: ChatFileRoots, topicId: string): string[] =>
  [roots.contextDir, ...evidenceRoots(roots)].map((dir) => join(dir, topicId));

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
  /** The machine starts them on its own: they stay. */
  startup: string[];
  /** Links to nowhere: the Trash cannot take them, so they are left. */
  brokenLinks: string[];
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
  try {
    return decodeCol(value) ?? "";
  } catch {
    // Bytes of some other kind: read as they are.
    return Buffer.from(value as Uint8Array).toString("utf8");
  }
};

/** A column that holds a working folder, by its name. */
const folderColumn = (table: string, column: string) =>
  column === "cwd" || column === "abs_path" || column.endsWith("project_path") || (table === "projects" && column === "path");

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

  for (const dir of chatFolders(roots, chat.topicId)) {
    // A link leads to the files of something else.
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    for (const file of filesUnder(dir)) found.add(resolve(file));
  }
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

  const removableFiles = [...found].filter((p) => removable(p, owned));
  const brokenLinks = removableFiles.filter((p) => !existsSync(p));
  const candidates = removableFiles.filter((p) => existsSync(p));
  const containers = evidenceRoots(roots);
  const claims = new Claims(candidates, owned, containers);
  const named = { $key: chat.sessionKey, $id: chat.topicId };
  /** Only the names a query uses can be bound to it. */
  const bound = (sql: string, more: Record<string, string | number> = {}) => ({
    ...(sql.includes("$key") && { $key: named.$key }),
    ...(sql.includes("$id") && { $id: named.$id }),
    ...more,
  });
  const claim = (table: string, row: Record<string, unknown>) => {
    for (const [column, value] of Object.entries(row)) {
      if (value == null || typeof value === "number") continue;
      const read = text(value);
      claims.read(read);
      if (folderColumn(table, column)) claims.under(read);
    }
  };

  // Who else names them: their tool results count, a file another chat made is often named nowhere else.
  const tables = survivingTables(db);
  for (const { name, byRow, sql } of tables) {
    if (!byRow) {
      if (claims.open) for (const row of db.query(sql).all(bound(sql)) as Array<Record<string, unknown>>) claim(name, row);
      continue;
    }
    const page = db.query(`${sql} AND t.rowid > $after ORDER BY t.rowid LIMIT ${PAGE}`);
    for (let after = 0; claims.open;) {
      const rows = page.all(bound(sql, { $after: after })) as Array<Record<string, unknown> & { _row: number }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        claim(name, row);
        await breathe();
      }
      after = rows[rows.length - 1]!._row;
    }
  }
  // Another chat's context folder is its own, named anywhere or not.
  for (const { id } of db.query("SELECT id FROM topics WHERE id != ?").all(chat.topicId) as Array<{ id: string }>) {
    claims.under(join(roots.contextDir, id));
  }

  // Without the containers: a job that runs through every chat's folder runs this one's too.
  const startup = new Claims(candidates, owned);
  for (const said of [...startupTexts(roots.startupDir), ...channelJobTexts(roots.channelsHome)]) startup.read(said);

  const watched = (db.query("SELECT MAX(id) AS id FROM chat_deletion_watch").get() as { id: number | null }).id;
  let mark = 0;
  /** Synchronous: nothing may be written between this reading and the removal that follows it. */
  const recheck = (): ReadonlySet<string> => {
    // Its watch was cleared under it: what was written meanwhile is not known.
    if (watched === null || !db.query("SELECT 1 FROM chat_deletion_watch WHERE id = ?").get(watched)) return new Set(candidates);
    const last = (db.query("SELECT COALESCE(MAX(seq), 0) AS n FROM chat_deletion_touched").get() as { n: number }).n;
    if (last > mark) {
      for (const { name, byRow, sql } of tables) {
        if (!byRow) {
          for (const row of db.query(sql).all(bound(sql)) as Array<Record<string, unknown>>) claim(name, row);
          continue;
        }
        const changed = `${sql} AND t.rowid IN (SELECT row_id FROM chat_deletion_touched WHERE tbl = '${name}' AND seq > $mark)`;
        for (const row of db.query(changed).all(bound(sql, { $mark: mark })) as Array<Record<string, unknown>>) claim(name, row);
      }
      mark = last;
    }
    return claims.shared;
  };

  return {
    own: candidates.filter((p) => !claims.shared.has(p) && !startup.shared.has(p)),
    shared: [...claims.shared],
    startup: [...startup.shared].filter((p) => !claims.shared.has(p)),
    brokenLinks,
    recheck,
  };
}
