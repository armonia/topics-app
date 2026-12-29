/**
 * Does a text name a file, or the folder it lies in? What "delete forever" asks
 * before removing anything, so every doubt answers yes: the file stays.
 *
 * Both sides are compared normalized: `%20`, shell and JSON escapes, the
 * composition of accents and the case do not tell two names apart. A folder
 * named at any level below an owned root keeps everything under it.
 *
 * Same rules in `native/server-chat-api/src/deletion/mentions.rs`.
 */
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** A name shorter than this says nothing alone: it counts with its folder. */
const DISTINCTIVE_NAME = 8;
/** An upload is stored behind the time it arrived; people cite the name without it. */
const UPLOAD_STAMP = /^[0-9]{13}-/;

const percentDecoded = (run: string): string => {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
};

const unescaped = (s: string): string =>
  s
    .replace(/\\+u([0-9a-fA-F]{4})/g, (all, hex: string) => {
      const code = parseInt(hex, 16);
      return code >= 0xd800 && code <= 0xdfff ? all : String.fromCharCode(code);
    })
    .replace(/\\+([ ()'"&;#!$[\]{}*?])/g, "$1")
    .replace(/\\/g, "/");

const folded = (s: string): string => s.replace(/\/{2,}/g, "/").normalize("NFC").toLowerCase();

export function normalizeMention(text: string): string {
  const decoded = text.includes("%") ? text.replace(/(?:%[0-9a-fA-F]{2})+/g, percentDecoded) : text;
  return folded(decoded.includes("\\") ? unescaped(decoded) : decoded);
}

/** The readings of a text: a stored `\n` is a line break in JSON, and a separator in a Windows path. */
function readings(text: string): string[] {
  const plain = normalizeMention(text);
  if (!text.includes("\\")) return [plain];
  return [plain, normalizeMention(text.replace(/\\+[ntr]/g, " "))];
}

interface Citation {
  /** The folder itself. */
  bare: boolean;
  /** Each pattern right in it, as written up to the next separator. */
  patterns: string[];
}

const NAME_CHAR = /[\p{L}\p{N}_-]/u;
const SEGMENT = /^[^/\s"'`;&|<>()]*/;
/** Long enough for a list of many chats in braces. */
const SEGMENT_MAX = 4000;
/** A piece in the middle of a pattern says which chat from this length on: a dash or one letter is in every id. */
const PIECE_MIN = 4;
const VARIABLE = /\$(?:\{[^}]*\}?|[a-z0-9_]*)/g;

/** How `text` names the folder `key`: itself, through a pattern, or not (a file or folder inside it is another thing). */
function citationOf(text: string, key: string): Citation {
  const found: Citation = { bare: false, patterns: [] };
  for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
    const next = text.charAt(at + key.length);
    if (NAME_CHAR.test(next) || (next === "." && NAME_CHAR.test(text.charAt(at + key.length + 1)))) continue;
    if (next !== "/") {
      found.bare = true;
      continue;
    }
    const start = at + key.length + 1;
    const segment = SEGMENT.exec(text.slice(start, start + SEGMENT_MAX))![0];
    if (/[*{$[]/.test(segment) || (segment.includes("?") && !segment.includes("="))) found.patterns.push(segment);
    else if (segment === "" || segment === "." || segment === "..") found.bare = true;
  }
  return found;
}

/**
 * Does a text that cites the folder of every chat mean the one of `chat`? The
 * folder and the bare id are not enough: a plain `ls` of it prints every id.
 * `lines`: `reading` has its stored line breaks as such, so `<id>/` is a path
 * and not the end of a line of that list.
 */
function meansChat(c: Citation, reading: string, lines: boolean, chat: string): boolean {
  if (!c.bare && c.patterns.length === 0) return false;
  if (lines && reading.includes(`${chat}/`)) return true;
  return c.patterns.some((p) => {
    if (p.includes("$") && reading.includes(chat)) return true;
    const [start = "", ...inner] = p.replace(VARIABLE, "*").split(/[*?[\]{},]/);
    return (start !== "" && chat.startsWith(start))
      || inner.some((piece) => piece.length >= PIECE_MIN && /[\p{L}\p{N}]/u.test(piece) && chat.includes(piece));
  });
}

const inside = (path: string, dir: string): boolean => {
  const rel = relative(dir, path);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** `<parent>/<name>` of a path: how it reads absolute, from `~` or relative. */
const tail = (path: string): string => normalizeMention(`${basename(dirname(path))}/${basename(path)}`);

interface Wanted {
  path: string;
  /** Any of these in a text names the file itself. */
  forms: string[];
  /** Folders between the file and its root: naming one keeps it. */
  folders: string[];
  /** Roots above it: a pattern there keeps it, and naming the folder keeps a short name right in it. */
  roots: Array<{ key: string; direct: boolean }>;
  /** Instead of the roots, for a file in a folder of one chat: the folders that hold them all, and the chat's name there. */
  holder: { keys: string[]; chat: string } | null;
  short: boolean;
}

function wanted(path: string, roots: readonly string[], containers: readonly string[]): Wanted {
  const name = basename(path).normalize("NFC");
  const short = name.length < DISTINCTIVE_NAME;
  const folders: string[] = [];
  const above: Wanted["roots"] = [];
  const container = containers.find((c) => inside(path, c));
  for (const root of roots) {
    if (!inside(path, root)) continue;
    if (container) continue;
    above.push({ key: tail(root), direct: dirname(path) === root });
    for (let dir = dirname(path); inside(dir, root); dir = dirname(dir)) {
      folders.push(normalizeMention(`${basename(root)}/${relative(root, dir).split(sep).join("/")}`));
    }
  }
  // Archiving moves a chat's folder from one container to another: a name it had there still counts.
  for (let dir = dirname(path); container && inside(dir, container); dir = dirname(dir)) {
    const rest = normalizeMention(relative(container, dir).split(sep).join("/"));
    folders.push(...containers.map((c) => `${tail(c)}/${rest}`));
  }
  const forms = [short ? tail(path) : normalizeMention(name)];
  const visible = name.replace(UPLOAD_STAMP, "");
  if (visible !== name) {
    const cited = visible.length < DISTINCTIVE_NAME ? `${basename(dirname(path))}/${visible}` : visible;
    forms.push(normalizeMention(cited));
  }
  const holder = container ? { keys: containers.map(tail), chat: normalizeMention(relative(container, path).split(sep)[0]!) } : null;
  return { path, forms, folders, roots: above, holder, short };
}

/** The candidates nobody has named yet, and those somebody has. */
export class Claims {
  private readonly left: Map<string, Wanted>;
  private readonly owned: string[];
  readonly shared = new Set<string>();

  /**
   * `containers`: folders below a root that hold one folder per chat. Naming one,
   * or a pattern that spans every chat's folder, says nothing about one chat's.
   */
  constructor(candidates: readonly string[], roots: readonly string[], containers: readonly string[] = []) {
    this.owned = roots.map((r) => resolve(r));
    this.left = new Map(candidates.map((p) => [p, wanted(p, this.owned, containers)]));
  }

  private keep(path: string): void {
    this.shared.add(path);
    this.left.delete(path);
  }

  /**
   * Every candidate under the working folder `dir` stays. A folder that holds a
   * whole owned root (the home, the disk) says nothing about the files in it.
   */
  under(dir: string): void {
    const value = dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
    if (!this.open || !isAbsolute(value)) return;
    const plain = normalizeMention(resolve(value));
    const folder = plain.endsWith("/") ? plain.slice(0, -1) : plain;
    const within = (path: string, of: string) => path.startsWith(`${of}/`);
    for (const path of this.left.keys()) {
      if (!within(normalizeMention(path), folder)) continue;
      if (!this.owned.some((r) => inside(path, r) && within(normalizeMention(r), folder))) this.keep(path);
    }
  }

  get open(): boolean {
    return this.left.size > 0;
  }

  /** Every candidate `text` names, itself or through its folder, stays. */
  read(text: string): void {
    if (!text) return;
    const all = readings(text);
    for (const [i, reading] of all.entries()) {
      const seen = new Map<string, Citation>();
      const cited = (key: string): Citation => {
        let c = seen.get(key);
        if (c === undefined) seen.set(key, (c = citationOf(reading, key)));
        return c;
      };
      for (const [path, w] of this.left) {
        const named = w.forms.some((f) => reading.includes(f))
          || w.folders.some((f) => cited(f).bare || cited(f).patterns.length > 0)
          || w.roots.some(({ key, direct }) => {
            const c = cited(key);
            return c.patterns.length > 0 || (c.bare && w.short && direct);
          })
          || w.holder?.keys.some((key) => meansChat(cited(key), reading, i === all.length - 1, w.holder!.chat));
        if (named) this.keep(path);
      }
    }
  }
}

/** The folder of a file as the confirmation says it: from `~` when it is under home. */
export function shownFolder(path: string, home = homedir()): string {
  const dir = dirname(path);
  if (dir === home) return "~";
  return inside(dir, home) ? `~/${relative(home, dir).split(sep).join("/")}` : dir;
}
