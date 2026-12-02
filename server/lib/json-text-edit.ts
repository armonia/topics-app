/**
 * Edits one value of a JSON document in place, as text: every byte outside
 * the edited value stays as it was (indentation, key order, escapes, compact
 * arrays). Parsing and re-serialising the whole document would rewrite every
 * other key in this file's formatting, and the file belongs to someone else
 * (Claude Code's `settings.json`, edited by hand and by the CLI).
 *
 * The input must already be valid JSON (callers `JSON.parse` it first): the
 * scanner trusts the grammar and only records where things are.
 */

/** The document does not have the shape the edit needs (a key on the path is not an object, or not an array). */
export class JsonShapeError extends Error {}

interface Entry {
  /** Where the entry starts: its key for an object member, its value for an array item. */
  start: number;
  key?: string;
  valueStart: number;
  /** Exclusive. */
  end: number;
}

interface Container {
  open: number;
  close: number;
  isObject: boolean;
  entries: Entry[];
}

const isWs = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";

function skipWs(text: string, i: number): number {
  while (i < text.length && isWs(text[i])) i++;
  return i;
}

function scanString(text: string, i: number): number {
  for (i++; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
  }
  return i;
}

function scanValue(text: string, i: number): number {
  const c = text[i];
  if (c === '"') return scanString(text, i);
  if (c === "{" || c === "[") return readContainer(text, i).close + 1;
  while (i < text.length && !isWs(text[i]) && text[i] !== "," && text[i] !== "]" && text[i] !== "}") i++;
  return i;
}

function readContainer(text: string, open: number): Container {
  const isObject = text[open] === "{";
  const closer = isObject ? "}" : "]";
  const entries: Entry[] = [];
  let i = skipWs(text, open + 1);
  if (text[i] === closer) return { open, close: i, isObject, entries };
  for (;;) {
    const start = i;
    let key: string | undefined;
    if (isObject) {
      const keyEnd = scanString(text, i);
      key = JSON.parse(text.slice(i, keyEnd)) as string;
      i = skipWs(text, skipWs(text, keyEnd) + 1);
    }
    const end = scanValue(text, i);
    entries.push({ start, key, valueStart: i, end });
    i = skipWs(text, end);
    if (text[i] !== ",") return { open, close: i, isObject, entries };
    i = skipWs(text, i + 1);
  }
}

/** The whitespace before `pos` on its line, or null when something else precedes it there. */
function indentBefore(text: string, pos: number): string | null {
  let i = pos - 1;
  while (i >= 0 && (text[i] === " " || text[i] === "\t")) i--;
  return i < 0 || text[i] === "\n" ? text.slice(i + 1, pos) : null;
}

/** The leading whitespace of the line `pos` is on. */
function lineIndent(text: string, pos: number): string {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** The document's indentation step, read off its first indented key. */
function indentUnit(text: string): string {
  return /\n([ \t]+)["{[]/.exec(text)?.[1] ?? "  ";
}

function render(value: unknown, unit: string, indent: string | null): string {
  if (indent === null) return JSON.stringify(value);
  return JSON.stringify(value, null, unit).replace(/\n/g, `\n${indent}`);
}

const splice = (text: string, from: number, to: number, insert: string): string => text.slice(0, from) + insert + text.slice(to);

function root(text: string): Container {
  const at = skipWs(text, 0);
  if (text[at] !== "{") throw new JsonShapeError("the document is not an object");
  return readContainer(text, at);
}

/** The member `key` of an object, the last one when repeated (that is the one `JSON.parse` keeps). */
function memberOf(c: Container, key: string): Entry | undefined {
  for (let i = c.entries.length - 1; i >= 0; i--) if (c.entries[i]!.key === key) return c.entries[i];
  return undefined;
}

/**
 * Walks `path` down from the root. `found` is the entry of the last key; when
 * a key is missing, `container` is the deepest object reached and `depth` how
 * many keys of the path exist.
 */
function walk(text: string, path: string[]): { container: Container; depth: number; found?: Entry } {
  let container = root(text);
  for (let depth = 0; depth < path.length; depth++) {
    const entry = memberOf(container, path[depth]!);
    if (!entry) return { container, depth };
    if (depth === path.length - 1) return { container, depth: path.length, found: entry };
    if (text[entry.valueStart] !== "{") throw new JsonShapeError(`${path.slice(0, depth + 1).join(".")} is not an object`);
    container = readContainer(text, entry.valueStart);
  }
  return { container, depth: 0 };
}

/** Adds an entry after the container's last one, in the container's own layout. */
function insertEntry(text: string, c: Container, key: string | undefined, value: unknown): string {
  const unit = indentUnit(text);
  const prefix = key === undefined ? "" : `${JSON.stringify(key)}: `;
  const last = c.entries[c.entries.length - 1];
  if (last) {
    const indent = indentBefore(text, last.start);
    const sep = indent === null ? ", " : `,\n${indent}`;
    return splice(text, last.end, last.end, `${sep}${prefix}${render(value, unit, indent)}`);
  }
  const outer = lineIndent(text, c.open);
  const inner = outer + unit;
  return splice(text, c.open + 1, c.close, `\n${inner}${prefix}${render(value, unit, inner)}\n${outer}`);
}

/** Removes one entry with its separator; the last one leaves an empty container. */
function removeEntry(text: string, c: Container, index: number): string {
  const n = c.entries.length;
  if (n === 1) return splice(text, c.open + 1, c.close, "");
  if (index < n - 1) return splice(text, c.entries[index]!.start, c.entries[index + 1]!.start, "");
  return splice(text, c.entries[index - 1]!.end, c.entries[index]!.end, "");
}

/** Sets the value at `path`, creating the missing objects on the way. */
export function jsonSet(text: string, path: string[], value: unknown): string {
  const { container, depth, found } = walk(text, path);
  if (found) return splice(text, found.valueStart, found.end, render(value, indentUnit(text), indentBefore(text, found.start)));
  let nested = value;
  for (let i = path.length - 1; i > depth; i--) nested = { [path[i]!]: nested };
  return insertEntry(text, container, path[depth], nested);
}

/** Removes the member at `path` (every copy of it); unchanged when absent. */
export function jsonDelete(text: string, path: string[]): string {
  for (;;) {
    const { container, found } = walk(text, path);
    if (!found) return text;
    text = removeEntry(text, container, container.entries.indexOf(found));
  }
}

function arrayAt(text: string, path: string[]): Container | null {
  const { found } = walk(text, path);
  if (!found) return null;
  if (text[found.valueStart] !== "[") throw new JsonShapeError(`${path.join(".")} is not an array`);
  return readContainer(text, found.valueStart);
}

const sameItem = (text: string, e: Entry, item: unknown): boolean =>
  JSON.stringify(JSON.parse(text.slice(e.valueStart, e.end))) === JSON.stringify(item);

/** Appends `item` to the array at `path` (created when missing); unchanged when already there. */
export function jsonArrayAdd(text: string, path: string[], item: unknown): string {
  const array = arrayAt(text, path);
  if (!array) return jsonSet(text, path, [item]);
  if (array.entries.some((e) => sameItem(text, e, item))) return text;
  return insertEntry(text, array, undefined, item);
}

/** Removes every copy of `item` from the array at `path`; unchanged when absent. */
export function jsonArrayRemove(text: string, path: string[], item: unknown): string {
  for (;;) {
    const array = arrayAt(text, path);
    const index = array ? array.entries.findIndex((e) => sameItem(text, e, item)) : -1;
    if (!array || index === -1) return text;
    text = removeEntry(text, array, index);
  }
}
