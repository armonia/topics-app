/**
 * The files of one chat (attachments, voice notes, screenshots), and which of
 * them somebody else also uses. Only files inside folders Topics owns are ever
 * candidates: a chat that names a project file does not own it.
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
  content: unknown;
  media: unknown;
  blocks: unknown;
  tool_calls: unknown;
}

const PAGE = 400;
/** A name shorter than this says nothing: only the full path counts as a mention. */
const DISTINCTIVE_NAME = 8;

const inside = (path: string, dir: string): boolean => {
  const rel = relative(dir, path);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const text = (value: unknown): string => {
  if (value == null) return "";
  return decodeCol(value as string) ?? "";
};

/** Tool results are not evidence: a listing of a folder names everybody's files. */
function withoutResults(json: string): string {
  if (!json) return "";
  // The one result field that says «this turn wrote the file».
  const shots = [...json.matchAll(/screenshot_path\\*"\s*:\s*\\*"([^"\\]+)/g)].map((m) => m[1]!);
  try {
    return [JSON.stringify(JSON.parse(json), (key, v) => (key === "result" || key === "output" || key === "error" ? undefined : v)), ...shots].join("\n");
  } catch {
    return json;
  }
}

function rowText(row: MessageRow): string {
  return [text(row.content), text(row.media), withoutResults(text(row.blocks)), withoutResults(text(row.tool_calls))].join("\n");
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every path under an owned folder that `haystack` names. */
function namedPaths(haystack: string, roots: ChatFileRoots, owned: readonly string[], into: Set<string>): void {
  const tail = `[^\\s"'\`)\\]<>\\\\,;|]+`;
  const clean = (p: string) => p.replace(/[.:]+$/, "");
  const home = homedir();
  for (const root of owned) {
    const forms = [root];
    if (inside(root, home)) forms.push(`~${root.slice(home.length)}`);
    for (const form of forms) {
      for (const m of haystack.matchAll(new RegExp(`${escape(form)}/(${tail})`, "g"))) into.add(resolve(root, clean(m[1]!)));
    }
  }
  for (const m of haystack.matchAll(new RegExp(`(?<![\\w.~-])/uploads/(${tail})`, "g"))) into.add(resolve(roots.uploadsDir, clean(m[1]!)));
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

const turn = () => new Promise<void>((done) => setImmediate(done));

export async function collectChatFiles(db: Database, roots: ChatFileRoots, chat: ChatFilesInput): Promise<ChatFiles> {
  const owned = [...new Set([roots.uploadsDir, roots.contextDir, ...roots.mediaDirs].map((r) => resolve(r)))];
  const found = new Set<string>();

  const mine = db.query(
    "SELECT rowid, content, media, blocks, tool_calls FROM messages WHERE session_key = ? AND rowid > ? ORDER BY rowid LIMIT ?",
  );
  for (let after = 0; ;) {
    const rows = mine.all(chat.sessionKey, after, PAGE) as MessageRow[];
    if (rows.length === 0) break;
    for (const row of rows) namedPaths(rowText(row), roots, owned, found);
    after = rows[rows.length - 1]!.rowid;
    await turn();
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

  // Who else names them.
  const needles = new Map(candidates.map((p) => [p, basename(p).length >= DISTINCTIVE_NAME ? basename(p) : p]));
  const shared = new Set<string>();
  const claim = (haystack: string) => {
    for (const [path, needle] of needles) {
      if (haystack.includes(needle)) { shared.add(path); needles.delete(path); }
    }
  };

  const others = db.query(
    "SELECT rowid, content, media, blocks, tool_calls FROM messages WHERE session_key != ? AND rowid > ? ORDER BY rowid LIMIT ?",
  );
  for (let after = 0; needles.size > 0;) {
    const rows = others.all(chat.sessionKey, after, PAGE) as MessageRow[];
    if (rows.length === 0) break;
    for (const row of rows) claim(rowText(row));
    after = rows[rows.length - 1]!.rowid;
    await turn();
  }
  const elsewhere: Array<[string, unknown[]]> = [
    ["SELECT preview_image AS a, description AS b, text AS c FROM tasks", []],
    ["SELECT content AS a, media AS b FROM task_comments", []],
    ["SELECT file_path AS a FROM topic_context_files WHERE topic_id != ?", [chat.topicId]],
    ["SELECT action_json AS a, deliver_json AS b FROM scheduled_jobs", []],
    ["SELECT content AS a FROM board_memory", []],
  ];
  for (const [sql, params] of elsewhere) {
    if (needles.size === 0) break;
    for (const row of db.query(sql).all(...(params as string[])) as Array<Record<string, unknown>>) claim(Object.values(row).map(text).join("\n"));
    await turn();
  }

  return { own: candidates.filter((p) => !shared.has(p)), shared: [...shared] };
}
