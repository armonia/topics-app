/**
 * What a primary switch ships out of `media/` (track MACHINE-24): only the
 * attachments a chat, a task or a view actually points at, plus whatever
 * changed in the last few days. The rest of the folder is agent working
 * trees, render passes and git clones — it stays on the machine that holds
 * it, decided on 2026-11-30.
 *
 * Both the bundle (`collectAttachmentFiles` in `primary-switch.ts`) and the
 * stand-alone script (`scripts/primary-working-set.ts`, for
 * `rsync --files-from`) call `workingSetMediaRelativePaths`, so the pre-copy
 * list and the switch itself read the same rule and cannot drift apart.
 *
 * How a chat cites a file, measured on a real DB: a `MEDIA:<path>` line the
 * end-of-turn sweep appends to `messages.content`; a bare absolute path under
 * the media folder (or its `~`-form) inside a message, a comment, a kickoff
 * or a tool result, sometimes between backticks; `tasks.preview_image`;
 * `task_comments.media` (a JSON array); a `/media/<rel>` URL; a
 * `/api/media?path=<abs>` URL, possibly `%2F`-encoded; a `file://` URL.
 * `messages.blocks`, `messages.tool_calls` and `message_tool_outputs.body`
 * are zstd blobs (`decodeCol`) and carry the same forms once decompressed.
 */
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { decodeCol } from "../../shared/message-blob";

/** A media file ships even when nothing cites it, when it changed more recently than this. */
export const MEDIA_RECENT_DAYS = 3;
const MEDIA_RECENT_MS = MEDIA_RECENT_DAYS * 24 * 60 * 60 * 1000;

/**
 * What ends a path token: a line break, a double quote or a backtick. Spaces,
 * apostrophes and parentheses do NOT end it (`Screenshot 2026-11-28 at
 * 10.30.00.png`, `image(1).png`, `it's.png` are real names): the tail is cut
 * back to the longest real file by `longestExistingFile`, not by a delimiter.
 */
const TOKEN_TAIL_RE = /^[^\r\n"`]*/;

/** The files under the media folder, keyed by NFC name: a citation is NFC, the name on disk may be NFD. */
type FileIndex = ReadonlyMap<string, string>;

/** The two forms an absolute path under `mediaDir` is written in: itself, and with `~` for the home directory. */
function mediaPrefixes(mediaDir: string, homeDir: string): string[] {
  const prefixes = [mediaDir];
  if (mediaDir === homeDir || mediaDir.startsWith(homeDir + sep)) prefixes.push(`~${mediaDir.slice(homeDir.length)}`);
  return prefixes;
}

/**
 * The longest prefix of `tail` that names a real FILE under the media folder
 * (looked up in `index`), never a folder: a folder named in prose is not a
 * reference to everything in it. Caps the scan at a generous file-name length.
 * Returns the name as it is on disk.
 */
function longestExistingFile(index: FileIndex, tail: string): string | null {
  const max = Math.min(tail.length, 400);
  for (let i = max; i > 0; i--) {
    const found = index.get(tail.slice(0, i));
    if (found !== undefined) return found;
  }
  return null;
}

/** `absPath`, relative to `mediaDir`, as a file of `index` (the name as on disk), or null. */
function relativeIfMediaFile(absPath: string, mediaDir: string, index: FileIndex): string | null {
  const rel = relative(mediaDir, absPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return index.get(rel.split(sep).join("/").normalize("NFC")) ?? null;
}

function expandTilde(p: string, homeDir: string): string {
  return p === "~" || p.startsWith("~/") ? join(homeDir, p.slice(1)) : p;
}

function decodeMaybe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** `absPath` with one of `prefixes` (mediaDir itself, or its `~` form) cut off, or null if it has none. */
function withoutMediaPrefix(absPath: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (absPath.startsWith(prefix)) return absPath.slice(prefix.length).replace(/^\/+/, "");
  }
  return null;
}

/**
 * Every occurrence of `anchor` in `line`, each followed by the run of
 * characters up to the next delimiter (never across the anchors that
 * overlap: `matchAll` would otherwise skip a second `anchor` sitting inside
 * the tail already consumed for the first).
 */
function tailsAfter(line: string, anchor: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = line.indexOf(anchor, from);
    if (at === -1) return out;
    const start = at + anchor.length;
    const tail = TOKEN_TAIL_RE.exec(line.slice(start))![0];
    out.push(tail);
    from = start + 1;
  }
}

/** Every reference to a file under `mediaDir` found in one already-decoded line. */
function refsInLine(line: string, index: FileIndex, prefixes: readonly string[]): string[] {
  const out: string[] = [];
  const addRelative = (tail: string) => {
    const found = longestExistingFile(index, tail);
    if (found) out.push(found);
  };
  const addAbsolute = (abs: string) => {
    const rel = withoutMediaPrefix(decodeMaybe(abs), prefixes);
    if (rel !== null) addRelative(rel);
  };
  // A bare absolute path under `mediaDir`, or its `~` form: the anchor itself is the prefix to cut off.
  for (const prefix of prefixes) for (const tail of tailsAfter(line, prefix)) addRelative(tail.replace(/^\/+/, ""));
  // `MEDIA:<abs>` (the end-of-turn sweep), `/api/media?path=<abs>` and `file://<abs>`: a full absolute path follows.
  for (const anchor of ["MEDIA:", "/api/media?path=", "file://"]) for (const tail of tailsAfter(line, anchor)) addAbsolute(tail);
  // `/media/<rel>`: already relative to `mediaDir`.
  for (const tail of tailsAfter(line, "/media/")) addRelative(decodeMaybe(tail));
  return out;
}

/**
 * Every reference to a file under `mediaDir` found anywhere in `text`.
 * Normalized to NFC and with the `\/` a JSON blob writes unescaped first, then
 * split by LINE before matching: a capture that crossed a line break would
 * eat the reference on the line after it, since `matchAll` never overlaps.
 */
export function mediaRefsInText(text: string | null | undefined, index: FileIndex, prefixes: readonly string[]): string[] {
  if (!text) return [];
  const normalized = text.normalize("NFC").replace(/\\\//g, "/");
  const out: string[] = [];
  for (const line of normalized.split("\n")) out.push(...refsInLine(line, index, prefixes));
  return out;
}

/** A zstd frame starts with this magic number: the only blobs `decodeCol` can read. */
function isCompressedBlob(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array && v.length > 4 && v[0] === 0x28 && v[1] === 0xb5 && v[2] === 0x2f && v[3] === 0xfd;
}

/** A SQL identifier, quoted. */
const quoteName = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** A virtual table (full-text index) and the shadow tables it keeps: derived data, never a citation of its own. */
function derivedTableNames(db: Pick<Database, "query">): Set<string> {
  const skip = new Set<string>();
  for (const row of db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'").all() as { name: string }[]) {
    skip.add(row.name);
    for (const suffix of ["data", "idx", "content", "docsize", "config"]) skip.add(`${row.name}_${suffix}`);
  }
  return skip;
}

/**
 * Every file under `mediaDir` a chat, a task or a view cites, read off the
 * whole DB once. EVERY text column of EVERY table is read, streamed row by row
 * (`.iterate()`, never `.all()`: a real DB is gigabytes), because a citation
 * lives in more places than the chat tables (open panels in `ui_state.value`,
 * `tasks.preview_rejected`, `topics.browser_state`, `messages.thinking`...).
 * A query that fails THROWS: a copy of a WAL DB without its `-shm` must stop
 * the run, not pass for a DB that cites nothing.
 */
export function citedMediaRelativePaths(
  db: Pick<Database, "query">, mediaDir: string, homeDir: string = homedir(), index: FileIndex = buildFileIndex(mediaDir),
): Set<string> {
  const prefixes = mediaPrefixes(mediaDir, homeDir);
  const out = new Set<string>();
  if (index.size === 0) return out;
  const addText = (text: string | null) => { for (const r of mediaRefsInText(text, index, prefixes)) out.add(r); };
  const addPath = (p: unknown) => { if (typeof p === "string" && p) { const r = relativeIfMediaFile(expandTilde(p, homeDir), mediaDir, index); if (r) out.add(r); } };
  const addValue = (v: unknown) => {
    if (typeof v === "string") addText(v);
    else if (isCompressedBlob(v)) addText(decodeCol(v));
  };

  const derived = derivedTableNames(db);
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
    .map((t) => t.name).filter((name) => !derived.has(name));
  for (const table of tables) {
    const columns = (db.query(`PRAGMA table_info(${quoteName(table)})`).all() as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) continue;
    const select = columns.map(quoteName).join(", ");
    const isPreview = (col: string) => table === "tasks" && col === "preview_image";
    const isMediaList = (col: string) => table === "task_comments" && col === "media";
    for (const row of db.query(`SELECT ${select} FROM ${quoteName(table)}`).iterate() as Iterable<Record<string, unknown>>) {
      for (const col of columns) {
        const v = row[col];
        if (isPreview(col)) addPath(v);
        else if (isMediaList(col) && typeof v === "string") {
          let parsed: unknown;
          try { parsed = JSON.parse(v); } catch { parsed = null; }
          if (Array.isArray(parsed)) for (const p of parsed) addPath(p);
        }
        addValue(v);
      }
    }
  }
  return out;
}

/** Every file under the media folder keyed by its NFC name, valued by its name as on disk. */
export function buildFileIndex(mediaDir: string): Map<string, string> {
  const index = new Map<string, string>();
  for (const rel of walkRelativeFiles(mediaDir)) index.set(rel.normalize("NFC"), rel);
  return index;
}

/** Every file under `root`, relative to it with forward slashes. Symbolic links are never followed. */
function walkRelativeFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const dirs = [""];
  while (dirs.length > 0) {
    const relDir = dirs.pop()!;
    for (const entry of readdirSync(join(root, relDir), { withFileTypes: true })) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) dirs.push(relPath);
      else if (entry.isFile()) out.push(relPath);
    }
  }
  return out;
}

/**
 * The working set of `mediaDir`: files the DB cites, plus files modified in
 * the last `MEDIA_RECENT_DAYS` days — sorted, for a stable `rsync --files-from`.
 */
export function workingSetMediaRelativePaths(
  db: Pick<Database, "query">, mediaDir: string, opts: { now?: number; homeDir?: string } = {},
): string[] {
  const now = opts.now ?? Date.now();
  const index = buildFileIndex(mediaDir);
  const cited = citedMediaRelativePaths(db, mediaDir, opts.homeDir ?? homedir(), index);
  const out: string[] = [];
  for (const rel of index.values()) {
    if (cited.has(rel) || now - statSync(join(mediaDir, ...rel.split("/"))).mtimeMs <= MEDIA_RECENT_MS) out.push(rel);
  }
  return out.sort();
}
