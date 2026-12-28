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

type Citation = "none" | "bare" | "glob";

const NAME_CHAR = /[\p{L}\p{N}_-]/u;
const SEGMENT = /^[^/\s"'`;&|<>()]*/;

/** How `text` names the folder `key`: itself, through a pattern, or not (a file or folder inside it is another thing). */
function citationOf(text: string, key: string): Citation {
  let found: Citation = "none";
  for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
    const next = text.charAt(at + key.length);
    if (NAME_CHAR.test(next) || (next === "." && NAME_CHAR.test(text.charAt(at + key.length + 1)))) continue;
    if (next !== "/") {
      found = "bare";
      continue;
    }
    const start = at + key.length + 1;
    const segment = SEGMENT.exec(text.slice(start, start + 200))![0];
    if (/[*{$[]/.test(segment) || (segment.includes("?") && !segment.includes("="))) return "glob";
    if (segment === "" || segment === "." || segment === "..") found = "bare";
  }
  return found;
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
  short: boolean;
}

function wanted(path: string, roots: readonly string[]): Wanted {
  const name = basename(path).normalize("NFC");
  const short = name.length < DISTINCTIVE_NAME;
  const folders: string[] = [];
  const above: Wanted["roots"] = [];
  for (const root of roots) {
    if (!inside(path, root)) continue;
    above.push({ key: tail(root), direct: dirname(path) === root });
    for (let dir = dirname(path); inside(dir, root); dir = dirname(dir)) {
      folders.push(normalizeMention(`${basename(root)}/${relative(root, dir).split(sep).join("/")}`));
    }
  }
  const forms = [short ? tail(path) : normalizeMention(name)];
  const visible = name.replace(UPLOAD_STAMP, "");
  if (visible !== name) {
    const cited = visible.length < DISTINCTIVE_NAME ? `${basename(dirname(path))}/${visible}` : visible;
    forms.push(normalizeMention(cited));
  }
  return { path, forms, folders, roots: above, short };
}

/** The candidates nobody has named yet, and those somebody has. */
export class Claims {
  private readonly left: Map<string, Wanted>;
  private readonly owned: string[];
  readonly shared = new Set<string>();

  constructor(candidates: readonly string[], roots: readonly string[]) {
    this.owned = roots.map((r) => resolve(r));
    this.left = new Map(candidates.map((p) => [p, wanted(p, this.owned)]));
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
    for (const reading of readings(text)) {
      const seen = new Map<string, Citation>();
      const cited = (key: string): Citation => {
        let c = seen.get(key);
        if (c === undefined) seen.set(key, (c = citationOf(reading, key)));
        return c;
      };
      for (const [path, w] of this.left) {
        const named = w.forms.some((f) => reading.includes(f))
          || w.folders.some((f) => cited(f) !== "none")
          || w.roots.some(({ key, direct }) => {
            const c = cited(key);
            return c === "glob" || (c === "bare" && w.short && direct);
          });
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
