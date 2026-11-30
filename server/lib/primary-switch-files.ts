/**
 * What a primary switch ships out of `media/` (track MACHINE-24): only the
 * attachments a chat, a task or a view actually points at, plus whatever
 * changed in the last few days. The rest of the folder is agent working
 * trees, render passes and git clones — it stays on the machine that holds
 * it, decided by Attilio on 2026-11-30.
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

/** What ends a path token wherever it starts: whitespace, a quote, a backtick, `)` or `]` — a line ends it too. */
const TOKEN_TAIL_RE = /^[^\s"'`)\]]*/;

/** The two forms an absolute path under `mediaDir` is written in: itself, and with `~` for the home directory. */
function mediaPrefixes(mediaDir: string, homeDir: string): string[] {
  const prefixes = [mediaDir];
  if (mediaDir === homeDir || mediaDir.startsWith(homeDir + sep)) prefixes.push(`~${mediaDir.slice(homeDir.length)}`);
  return prefixes;
}

/**
 * The longest prefix of `tail` that names a real FILE under `mediaDir`, never
 * a folder: a folder named in prose is not a reference to everything in it.
 * Caps the scan at a generous file-name length so one run-on line of prose
 * cannot turn into thousands of `stat` calls.
 */
function longestExistingFile(mediaDir: string, tail: string): string | null {
  const max = Math.min(tail.length, 400);
  for (let i = max; i > 0; i--) {
    const candidate = tail.slice(0, i);
    try {
      if (statSync(join(mediaDir, ...candidate.split("/"))).isFile()) return candidate;
    } catch {
      // not this prefix: keep trimming
    }
  }
  return null;
}

/** `absPath`, relative to `mediaDir` with forward slashes, or null when it is outside it or not a file. */
function relativeIfMediaFile(absPath: string, mediaDir: string): string | null {
  const rel = relative(mediaDir, absPath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  try {
    return statSync(join(mediaDir, rel)).isFile() ? rel.split(sep).join("/") : null;
  } catch {
    return null;
  }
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
function refsInLine(line: string, mediaDir: string, prefixes: readonly string[]): string[] {
  const out: string[] = [];
  const addRelative = (tail: string) => {
    const found = longestExistingFile(mediaDir, tail);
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
export function mediaRefsInText(text: string | null | undefined, mediaDir: string, prefixes: readonly string[]): string[] {
  if (!text) return [];
  const normalized = text.normalize("NFC").replace(/\\\//g, "/");
  const out: string[] = [];
  for (const line of normalized.split("\n")) out.push(...refsInLine(line, mediaDir, prefixes));
  return out;
}

function tryQuery<T>(db: Pick<Database, "query">, sql: string): T[] {
  try {
    return db.query(sql).all() as T[];
  } catch {
    // An older or synthetic DB without this table: nothing to cite from it.
    return [];
  }
}

/** Every file under `mediaDir` a chat, a task or a view cites, read off the whole DB once. */
export function citedMediaRelativePaths(db: Pick<Database, "query">, mediaDir: string, homeDir: string = homedir()): Set<string> {
  const prefixes = mediaPrefixes(mediaDir, homeDir);
  const out = new Set<string>();
  const addText = (text: unknown) => { for (const r of mediaRefsInText(typeof text === "string" ? text : null, mediaDir, prefixes)) out.add(r); };
  const addPath = (p: unknown) => { if (typeof p === "string" && p) { const r = relativeIfMediaFile(expandTilde(p, homeDir), mediaDir); if (r) out.add(r); } };

  for (const row of tryQuery<{ content: string | null; blocks: unknown; tool_calls: unknown }>(db, "SELECT content, blocks, tool_calls FROM messages")) {
    addText(row.content);
    addText(decodeCol(row.blocks));
    addText(decodeCol(row.tool_calls));
  }
  for (const row of tryQuery<{ body: unknown }>(db, "SELECT body FROM message_tool_outputs")) addText(decodeCol(row.body));
  for (const row of tryQuery<{ text: string | null; description: string | null; preview_image: string | null }>(
    db, "SELECT text, description, preview_image FROM tasks",
  )) {
    addText(row.text);
    addText(row.description);
    addPath(row.preview_image);
  }
  for (const row of tryQuery<{ content: string | null; media: string | null }>(db, "SELECT content, media FROM task_comments")) {
    addText(row.content);
    if (row.media) {
      let parsed: unknown;
      try { parsed = JSON.parse(row.media); } catch { parsed = null; }
      if (Array.isArray(parsed)) for (const p of parsed) addPath(p);
    }
  }
  return out;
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
  const cited = citedMediaRelativePaths(db, mediaDir, opts.homeDir ?? homedir());
  const out: string[] = [];
  for (const rel of walkRelativeFiles(mediaDir)) {
    if (cited.has(rel) || now - statSync(join(mediaDir, ...rel.split("/"))).mtimeMs <= MEDIA_RECENT_MS) out.push(rel);
  }
  return out.sort();
}
