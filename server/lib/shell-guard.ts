/**
 * What no agent reads: Topics' own secrets and the credentials of the home, and
 * the one judgement of a shell line against them.
 *
 * A word is judged by where it LEADS on this disk, after the line's quotes,
 * variables, braces, globs and folder changes, never by how it is written. A
 * recursive reader or lister that starts above a protected item is refused too.
 * It is still not a shell: it stops what a command does by mistake or by habit,
 * not a program written to get around it.
 *
 * ONE FILE, NODE ONLY: the same text is the server's rule and the `PreToolUse`
 * hook of the CLIs that run their own shell (see `shell-guard-hook.ts`), so it
 * imports nothing from this repository.
 *
 * Twin: `native/turn-host/src/folder_guard.rs`, held to the same answers by
 * `turn-host-guards-contract.test.ts`.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { isTopicsSecretPath } from "./topics-secret-path";

export const REASON_PROTECTED =
  "Comando bloccato: apre o elenca una cartella o un file protetto (segreti di Topics o credenziali), che gli agenti non leggono. " +
  "Per una ricerca parti da una cartella più stretta, oppure escludi la voce protetta (per esempio --exclude-dir=.topics-secrets). Per l'API locale usa gli strumenti di Topics (`topics api /api/...` se la CLI installata ha il comando).";
export const REASON_TOO_LONG =
  "Comando bloccato: riga troppo lunga per essere controllata. Scrivi il contenuto in un file, o spezza il comando.";

/** Longest line judged, heredoc bodies of data not counted. */
export const MAX_LINE = 32_768;

/** The folder no agent opens, wherever it sits. */
const SECRET_FOLDER = ".topics-secrets";
/** Inside the Topics home. A trailing `*` is a name prefix. */
const TOPICS_ITEMS = ["secrets", "secrets-backup-*", "session-signing.key", "session-tokens", "daemon-state.json", "license-token", "protected-paths.json"];
/** Inside the user's home. */
const HOME_ITEMS = [".ssh", ".claude/.credentials.json", ".codex/auth.json", ".topics-server-env"];
/** Of `.ssh`, what is public or plain configuration. */
const SSH_PUBLIC = /^(known_hosts|config|[^/]*\.pub)$/;

const FOLD_CASE = process.platform === "darwin" || process.platform === "win32";
const WINDOWS = process.platform === "win32";
/** A name as the file system compares it (see `protected-app-data.ts`). */
const fold = (s: string): string => (FOLD_CASE ? s.normalize("NFKC").toUpperCase().toLowerCase() : s);
const parts = (p: string): string[] => p.split(WINDOWS ? /[\\/]/ : "/").filter(Boolean);

const userHome = (): string => process.env.HOME || homedir();

export interface Item { base: string; rel: string[] }

/** The protected places of this user. `<topics home>/protected-paths.json` adds to the list: an array of paths, `~/` for the home. */
export function protectedItems(): Item[] {
  const home = userHome();
  const topicsHomes = [...new Set([join(home, ".topics"), process.env.TOPICS_HOME || join(home, ".topics")])];
  const items: Item[] = HOME_ITEMS.map((i) => ({ base: home, rel: i.split("/") }));
  for (const base of topicsHomes) {
    for (const name of [SECRET_FOLDER, ...TOPICS_ITEMS]) items.push({ base, rel: [name] });
    try {
      const extra: unknown = JSON.parse(readFileSync(join(base, "protected-paths.json"), "utf8"));
      for (const p of Array.isArray(extra) ? extra : []) {
        if (typeof p !== "string" || !p.trim()) continue;
        const abs = resolve(home, p.trim().replace(/^~(?=$|[\\/])/, () => home));
        items.push({ base: dirname(abs), rel: [abs.slice(dirname(abs).length).replace(/^[\\/]+/, "")] });
      }
    } catch { /* no additions */ }
  }
  return items;
}

const sameName = (name: string, rule: string): boolean =>
  rule.endsWith("*") ? fold(name).startsWith(fold(rule.slice(0, -1))) : fold(name) === fold(rule);

/** Is `abs`, as written, a protected item or inside one? */
export function isProtectedPath(abs: string, items: Item[] = protectedItems()): boolean {
  const own = parts(abs);
  if (own.some((p) => fold(p) === SECRET_FOLDER)) return true;
  return items.some(({ base, rel }) => {
    const b = parts(base);
    if (own.length < b.length + rel.length) return false;
    if (!b.every((p, i) => fold(own[i]!) === fold(p))) return false;
    if (!rel.every((r, i) => sameName(own[b.length + i]!, r))) return false;
    return !(rel[0] === ".ssh" && SSH_PUBLIC.test(own.slice(b.length + 1).join("/")));
  });
}

const exists = (path: string): boolean => {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return true; }
};

/** `abs` with links and `..` followed as the kernel does, and whether it goes through something protected that exists. */
function walk(abs: string, items: Item[]): { real: string; reaches: boolean } {
  // A network share is not this disk, and asking it can take twenty seconds.
  if (WINDOWS && /^[\\/]{2}(?![?.][\\/])/.test(abs)) return { real: abs, reaches: false };
  let cur = parse(abs).root || sep;
  let rest = parts(abs.slice(parse(abs).root.length));
  let hops = 0;
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (part === ".") continue;
    if (part === "..") { cur = dirname(cur); continue; }
    const next = join(cur, part);
    const publicKeyFile = rest.length === 1 && fold(part) === ".ssh" && SSH_PUBLIC.test(rest[0]!);
    if (!publicKeyFile && isProtectedPath(next, items) && exists(next)) return { real: next, reaches: true };
    let link = false;
    try { link = lstatSync(next).isSymbolicLink(); } catch { return { real: join(next, ...rest), reaches: false }; }
    if (!link) { cur = next; continue; }
    if (++hops > 32) break;
    let target: string;
    try { target = readlinkSync(next); } catch { break; }
    if (isAbsolute(target)) cur = parse(target).root;
    rest = [...parts(isAbsolute(target) ? target.slice(parse(target).root.length) : target), ...rest];
  }
  return { real: cur, reaches: false };
}

/** Does this path lead into something protected? */
export function reachesProtected(path: string, items: Item[] = protectedItems()): boolean {
  return walk(isAbsolute(path) ? path : `${process.cwd()}/${path}`, items).reaches;
}

/** What a route that hands out files refuses: a protected place as written, or one a link leads into. */
export function isOffLimits(abs: string, items: Item[] = protectedItems()): boolean {
  // The secret folder is refused in any case spelling, on every file system.
  return isTopicsSecretPath(abs) || isProtectedPath(abs, items) || reachesProtected(abs, items);
}

/** As `isOffLimits`, and also a folder with something protected inside: what copying, moving or reading whole would take along. */
export function holdsProtected(abs: string, items: Item[] = protectedItems()): boolean {
  return isOffLimits(abs, items) || protectedBelow(abs, items).length > 0;
}

/** The protected items that exist below `dir`, each as its path from there. */
export function protectedBelow(dir: string, items: Item[] = protectedItems()): string[][] {
  const real = parts(walk(dir, items).real);
  const out: string[][] = [];
  for (const { base, rel } of items) {
    let full = [join(base, ...rel)];
    if (rel[rel.length - 1]!.endsWith("*")) {
      const parent = join(base, ...rel.slice(0, -1));
      full = list(parent).filter((n) => sameName(n, rel[rel.length - 1]!)).map((n) => join(parent, n));
    }
    for (const path of full) {
      if (!exists(path)) continue;
      const own = parts(walk(dirname(path), items).real).concat(parts(path).slice(-1));
      if (own.length > real.length && real.every((p, i) => fold(own[i]!) === fold(p))) out.push(own.slice(real.length));
    }
  }
  return out;
}

function list(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

// ---------------------------------------------------------------- the line

/** `bare`: it holds a wildcard or an expansion outside quotes, which the shell expands before the command sees it. */
interface Word { text: string; raw: string; quoted: boolean; bare?: boolean; subs: string[] }
interface Command { words: Word[]; redirects: Word[]; heredocs: string[]; piped: boolean }

const ANSI: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' };

/** The index past the `)` or backtick that closes what starts at `from`. */
function closing(s: string, from: number, open: string, close: string): number {
  let depth = 1;
  let quote = "";
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === close && --depth === 0) return i;
    else if (c === open && open !== close) depth++;
  }
  return s.length;
}

/**
 * The simple commands of a line. `text` of a word is what the shell hands over
 * (quotes and escapes removed, variables still written), `raw` the same with
 * backslashes kept, for the shells where they separate folders.
 */
function commandsOf(line: string): Command[] {
  const out: Command[] = [];
  let cmd: Command = { words: [], redirects: [], heredocs: [], piped: false };
  let word: Word | null = null;
  let redirect = false;
  const pending: { end: string; into: Command }[] = [];
  let heredocNext = false;
  const add = (text: string, raw = text): Word => {
    word ??= { text: "", raw: "", quoted: false, subs: [] };
    word.text += text;
    word.raw += raw;
    return word;
  };
  const endWord = (): void => {
    if (!word) return;
    if (heredocNext) { pending.push({ end: word.text, into: cmd }); heredocNext = false; }
    else (redirect ? cmd.redirects : cmd.words).push(word);
    redirect = false;
    word = null;
  };
  const endCommand = (piped = false): void => {
    endWord();
    cmd.piped = piped;
    if (cmd.words.length || cmd.redirects.length || pending.some((p) => p.into === cmd)) out.push(cmd);
    cmd = { words: [], redirects: [], heredocs: [], piped: false };
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    const next = line[i + 1] ?? "";
    if (c === "\\") {
      if (next === "\n") { i++; continue; }
      add(next, `\\${next}`);
      i++;
    } else if (c === "$" && next === "'") {
      const w = add("");
      w.quoted = true;
      for (i += 2; i < line.length && line[i] !== "'"; i++) {
        if (line[i] !== "\\") { add(line[i]!); continue; }
        const hex = /^x([0-9a-fA-F]{1,2})|^([0-7]{1,3})|^u([0-9a-fA-F]{1,4})/.exec(line.slice(i + 1, i + 7));
        if (hex) {
          add(String.fromCharCode(parseInt(hex[1] ?? hex[2] ?? hex[3]!, hex[2] ? 8 : 16)));
          i += hex[0].length;
        } else add(ANSI[line[++i] ?? ""] ?? line[i] ?? "");
      }
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      const body = line.slice(i + 1, end < 0 ? line.length : end);
      add(body).quoted = true;
      i = end < 0 ? line.length : end;
    } else if (c === '"') {
      add("").quoted = true;
      for (i++; i < line.length && line[i] !== '"'; i++) {
        const d = line[i]!;
        if (d === "\\" && '"\\$`\n'.includes(line[i + 1] ?? "")) add(line[++i]!, `\\${line[i]}`);
        else if (d === "`" || (d === "$" && line[i + 1] === "(")) {
          const from = i + (d === "`" ? 1 : 2);
          const end = closing(line, from, d === "`" ? "`" : "(", d === "`" ? "`" : ")");
          add(line.slice(i, end + 1)).subs.push(line.slice(from, end));
          i = end;
        } else add(d);
      }
    } else if (c === "`" || ((c === "$" || c === "<" || c === ">") && next === "(")) {
      const from = i + (c === "`" ? 1 : 2);
      const end = closing(line, from, c === "`" ? "`" : "(", c === "`" ? "`" : ")");
      add(line.slice(i, end + 1)).subs.push(line.slice(from, end));
      i = end;
    } else if (c === "$" && next === "{") {
      const end = closing(line, i + 2, "{", "}");
      add(line.slice(i, end + 1)).bare = true;
      i = end;
    } else if (c === " " || c === "\t" || c === "\r") endWord();
    else if (c === "#" && !word) {
      while (i + 1 < line.length && line[i + 1] !== "\n") i++;
    } else if (c === "\n") {
      endCommand();
      while (pending.length) {
        const { end, into } = pending.shift()!;
        const body: string[] = [];
        while (i + 1 < line.length) {
          const stop = line.indexOf("\n", i + 1);
          const text = line.slice(i + 1, stop < 0 ? line.length : stop);
          i = stop < 0 ? line.length : stop;
          if (text.trim() === end) break;
          body.push(text);
        }
        into.heredocs.push(body.join("\n"));
      }
    } else if (c === "<" && next === "<" && line[i + 2] !== "<") {
      endWord();
      heredocNext = true;
      i += line[i + 2] === "-" ? 2 : 1;
    } else if (c === "<" || c === ">") {
      if (word && /^\d$/.test((word as Word).text)) word = null;
      endWord();
      redirect = true;
      while (line[i + 1] === c || line[i + 1] === "&" || line[i + 1] === "|") i++;
    } else if (c === "&" && next === ">") endWord();
    else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      endCommand(c === "|" && next !== "|");
      if ((c === "|" || c === "&") && next === c) i++;
    } else if ((c === "{" || c === "}") && !word && /^(\s|;|$)/.test(next)) endCommand();
    else {
      const w = add(c);
      if ("*?[$".includes(c)) w.bare = true;
    }
  }
  endCommand();
  return out;
}

type Bindings = Map<string, string[]>;
const MAX_VALUES = 64;
/** Folders a line may have moved to and still be judged from. */
const MAX_DIRS = 16;
/** Places on disk one line may ask about, repeats not counted. Past it the line is refused unjudged. */
const MAX_LOOKUPS = 20_000;
/** What looking below a folder costs, in lookups. */
const BELOW_COST = 20;

/** What one judgement has already asked the disk. */
interface Seen { reach: Map<string, boolean>; below: Map<string, string[][]>; spent: number }

/** The answer for `key`, asked once. Over budget: true, so that everything stops. */
function once<T>(seen: Seen, map: Map<string, T>, key: string, cost: number, over: T, ask: () => T): T {
  let found = map.get(key);
  if (found === undefined) {
    if ((seen.spent += cost) > MAX_LOOKUPS) return over;
    map.set(key, found = ask());
  }
  return found;
}

/** `a{b,c}d` and `{1..3}`. */
function braces(s: string, out: string[] = []): string[] {
  if (out.length >= MAX_VALUES) return out;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{" || s[i - 1] === "$") continue;
    let depth = 0;
    const commas: number[] = [];
    for (let j = i; j < s.length; j++) {
      if (s[j] === "{") depth++;
      else if (s[j] === "," && depth === 1) commas.push(j);
      else if (s[j] === "}" && --depth === 0) {
        const range = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])$/.exec(s.slice(i + 1, j));
        let options: string[] = [];
        if (commas.length) options = [i, ...commas].map((from, k) => s.slice(from + 1, commas[k] ?? j));
        else if (range) {
          const letters = /[a-zA-Z]/.test(range[1]!);
          const [a, b] = [range[1]!, range[2]!].map((v) => (letters ? v.charCodeAt(0) : Number(v)));
          for (let k = 0; k <= Math.min(Math.abs(b! - a!), MAX_VALUES); k++) {
            const n = a! + (b! >= a! ? k : -k);
            options.push(letters ? String.fromCharCode(n) : String(n));
          }
        }
        if (!options.length) break;
        for (const o of options) braces(s.slice(0, i) + o + s.slice(j + 1), out);
        return out;
      }
    }
  }
  out.push(s);
  return out;
}

const VARIABLE = /\$(?:env:(\w+)|\{env:(\w+)\}|\{(\w+)(?::?[-=]([^}]*))?\}|(\w+))|%(\w+)%/gi;

/** Every value a word may take: braces, the line's variables, `~`. */
function values(text: string, bindings: Bindings): string[] {
  let out = braces(text);
  for (let round = 0; round < 3 && out.some((s) => s.includes("$") || s.includes("%")); round++) {
    out = out.flatMap((s) => {
      VARIABLE.lastIndex = 0;
      const m = VARIABLE.exec(s);
      if (!m) return [s];
      const name = m[1] ?? m[2] ?? m[3] ?? m[5] ?? m[6]!;
      const found = bindings.get(name) ?? (m[1] || m[2] || m[6] ? bindings.get(name.toUpperCase()) : undefined) ?? (m[4] !== undefined ? [m[4]] : undefined);
      // Unknown: taken as empty, as the shell does.
      return (found ?? [""]).map((v) => s.slice(0, m.index) + v + s.slice(m.index + m[0].length));
    }).slice(0, MAX_VALUES);
  }
  return out.map((s) => s.replace(/^~(?=$|[\\/])/, () => userHome()));
}

/** Git Bash writes `C:\x` as `/c/x`. */
const native = (path: string): string => (WINDOWS ? path.replace(/^\/([a-zA-Z])(?=\/|$)/, "$1:") : path);
const under = (dir: string, path: string): string => (isAbsolute(native(path)) ? native(path) : `${dir}/${path}`);

/** A glob of one name, as a test of names. */
function nameTest(pattern: string): RegExp {
  const source = pattern.replace(/\[!?\^?([^\]]*)\]|\*+|\?|[.+^${}()|\\[\]]/g, (m, set?: string) =>
    set !== undefined ? `[${m[1] === "!" || m[1] === "^" ? "^" : ""}${set.replace(/\\/g, "\\\\")}]` : m[0] === "*" ? ".*" : m === "?" ? "." : `\\${m}`);
  try { return new RegExp(`^${source}$`, FOLD_CASE ? "i" : ""); } catch { return /^$/; }
}

const GLOB = /[*?[]/;
/** A wildcard takes a hidden name only when it starts with the dot itself. */
const matches = (pattern: string, name: string): boolean => (!name.startsWith(".") || pattern.startsWith(".")) && nameTest(pattern).test(name);

/** Does a glob word lead into something protected: a name on disk, or an item itself. */
function globReaches(abs: string, items: Item[]): boolean {
  const root = parse(abs).root || sep;
  const segments = parts(abs.slice(root.length));
  let found = [root];
  let budget = 512;
  for (const [i, segment] of segments.entries()) {
    const rest = segments.slice(i + 1);
    const next: string[] = [];
    for (const dir of found) {
      if (!GLOB.test(segment)) { next.push(`${dir.replace(/[\\/]$/, "")}/${segment}`); continue; }
      // The items themselves first: a big folder must not push them past the budget.
      for (const { base, rel } of items) {
        const full = parts(base).concat(rel);
        const at = parts(dir).length;
        if (full.length > at && parts(dir).every((p, k) => fold(full[k]!) === fold(p)) && matches(segment, full[at]!.replace(/\*$/, ""))) {
          const path = `${dir.replace(/[\\/]$/, "")}/${full[at]}`;
          if (!path.endsWith("*") && walk([path, ...rest].join("/"), items).reaches) return true;
        }
      }
      for (const name of list(dir)) {
        if (budget <= 0) break;
        if (matches(segment, name)) { next.push(`${dir.replace(/[\\/]$/, "")}/${name}`); budget--; }
      }
    }
    found = next;
  }
  return found.some((path) => walk(path, items).reaches);
}

function pathReaches(path: string, dirs: string[], items: Item[], seen: Seen): boolean {
  if (!path || path.length > 4096 || path.includes("\n")) return false;
  // A name past the file system's limit matches nothing: prose in quotes (an SQL query) is one such word.
  if (path.split(/[\\/]/).some((s) => s.replace(/\[[^\]]*\]/g, "x").replace(/\*/g, "").length > 255)) return false;
  return dirs.some((dir) => {
    const abs = under(dir, path);
    const glob = GLOB.test(path);
    return once(seen, seen.reach, `${glob}${abs}`, glob ? BELOW_COST : 1, true, () => (glob ? globReaches(abs, items) : walk(abs, items).reaches));
  });
}

const SHELLS = /^(ba|z|da|k)?sh$|^(pwsh|powershell)$/i;
const INTERPRETERS = /^(python[\d.]*|node|bun|ruby|perl|php|deno)$/i;
const WRAPPERS = /^(sudo|env|nice|time|nohup|command|builtin|exec|xargs|timeout|stdbuf|then|do|else|elif|if|while|until|!)$/;
/** Options whose value is a pattern to leave out or to compare, not a path to open. */
const PATTERN_OPTION = /^(--(exclude|ignore)[\w-]*|--i?glob|-g|-i?path|-i?name|-i?wholename|-i?regex|--include(-dir)?|-Exclude|-Include|-Filter|-Pattern)$/i;
/** Options whose value is a text of the command's own. */
const TEXT_OPTION = /^(-m|--message|--body|--title|--grep|--format|--pretty)$/;
/** Commands that open no content: the public side of a key folder stays usable. */
const NO_CONTENT = /^(test|\[|\[\[|chmod|chown|mkdir)$/;
/** Commands that read the key they are given without showing it. */
const KEY_USERS = /^(ssh|scp|sftp|ssh-add)$/;
const CHANGE_DIR = /^(cd|chdir|pushd|set-location|sl|push-location)$/i;
const HAS_DIR_OPTION = /^(git|tar|make|ninja|env|bsdtar|gtar)$/;

/** A perl program that only substitutes: no `e` flag, nothing run or read in what it writes. */
const PURE_SUBSTITUTION = /^\s*(s|y|tr)\/(?:\\.|[^\\/])*\/(?:\\.|[^\\/<`@{])*\/[gimsxrpI0-9]*\s*;?\s*$/;

/** The words whose wildcards are a regex: the lone program, or each plain substitution `sed` takes after `-e`. */
function programWords(name: string, words: Word[]): Set<Word> {
  const one = programWord(name, words);
  const given = /^g?sed$/.test(name)
    ? words.filter((w, i) => words[i - 1]?.text === "-e" && w.quoted && !w.bare && PURE_SUBSTITUTION.test(w.text))
    : [];
  return new Set(one ? [one, ...given] : given);
}

/** A path written in the code handed to an interpreter; a hidden name after a slash is also tried from the home. */
function codeReaches(body: string, dirs: string[], bindings: Bindings, items: Item[], seen: Seen): boolean {
  return body.split(/[\s'"()=,;<>`]+/).some((piece) => {
    if (!/[\\/~]/.test(piece)) return false;
    const hidden = /[\\/]\.\w[\s\S]*/.exec(piece);
    return [...values(piece, bindings), ...(hidden ? [userHome() + hidden[0]] : [])].some((v) => pathReaches(v, dirs, items, seen));
  });
}

/** The files a sed program reads or writes (`r`, `R`, `w`, `W`): the rest of the command, after an address or a flag. */
function sedFiles(program: string): string[] {
  const out: string[] = [];
  for (const part of program.split(/[;\n{}]/)) {
    if (part.length > 4096) continue;
    for (const m of part.matchAll(/[rRwW]/g)) {
      const file = part.slice(m.index + 1).trim();
      // Sed expands no wildcard in these names.
      if (file && !GLOB.test(file) && /(^|[0-9$!/]|\/[gpimI0-9]*)\s*$/.test(part.slice(0, m.index))) out.push(file);
    }
  }
  return out;
}

/** The string `xargs` replaces with each name it is fed, and where the words that hold it start. */
function replaced(words: Word[]): { mark: string; from: number } | null {
  const at = words.findIndex((w) => baseName(w.text) === "xargs");
  if (at < 0) return null;
  for (let i = at + 1; i < words.length && words[i]!.text.startsWith("-"); i++) {
    const text = words[i]!.text;
    if (text === "-I") return words[i + 1] ? { mark: words[i + 1]!.text, from: i + 2 } : null;
    const attached = /^-I(.+)$/.exec(text) ?? /^(?:-i|--replace)(?:=?(.+))?$/.exec(text);
    if (attached) return { mark: attached[1] ?? "{}", from: i + 1 };
  }
  return null;
}

/** A line that only prints names and sizes on screen: no pipe, no file written, nothing else that could take them. */
function onlyNames(commands: Command[]): boolean {
  return commands.every((c) => {
    const [head, ...args] = c.words.map((w) => w.text);
    return !c.piped && !c.heredocs.length && c.words.every((w) => !w.subs.length) && /^(ls|du|find|cd|pwd|echo)$/.test(head ?? "")
      && c.redirects.every((r) => r.text === "/dev/null") && !args.some((a) => /^(-exec|-execdir|-ok|-okdir|-delete|-fls|-fprint|-X$|-files0-from|--files0-from|--exclude-from)/.test(a));
  });
}

/**
 * The one word of `sed`, `awk` or `perl` whose wildcards are a regex: the program, written whole inside quotes.
 * For sed and awk it is the first word that is no option, and only when no option gives a program; for perl,
 * which takes its program from `-e`, only a plain substitution. Anything that could run or read is judged whole.
 */
function programWord(name: string, words: Word[]): Word | null {
  const texts = words.map((w) => w.text);
  let found: Word | undefined;
  if (name === "perl") {
    const at = texts.flatMap((a, i) => (/^-[a-zA-Z0-9]*[eE]$/.test(a) ? [i] : []));
    found = at.length === 1 && PURE_SUBSTITUTION.test(texts[at[0]! + 1] ?? "") && !/\(\?\??\{/.test(texts[at[0]! + 1]!) ? words[at[0]! + 1] : undefined;
  } else if (/^(g?sed|[gmn]?awk)$/.test(name)) {
    const isStream = name.endsWith("sed");
    if (texts.some((a) => (isStream ? /^-[a-zA-Z]*[ef]|^--(exp|fil)/ : /^-[a-zA-Z]*[efE]|^--(fil|sou|exe)/).test(a))) return null;
    found = words.find((w, i) => w.text !== "" && !w.text.startsWith("-") && !(!isStream && /^-[Fv]$/.test(texts[i - 1] ?? "")));
    // Sed's `e` runs a command; an awk string can name a file to open or a command to run.
    if (found && (isStream ? /(^|[;{}0-9$/\s])e(\s|;|$)|\/[gpimI0-9]*e[gpimI0-9]*\s*(;|}|$)/ : /"|system|getline/).test(found.text)) return null;
  }
  return found && found.quoted && !found.bare ? found : null;
}

const baseName = (s: string): string => s.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");

/** `only`: name tests every printed entry passes, when the walk prints nothing else. */
interface Walker { starts: string[]; excludes: string[]; hidden: boolean; depth: number; only?: string[] }

/** What a recursive reader or lister starts from, or null when the command is not one. */
function recursion(name: string, args: string[], piped: boolean, alone: boolean): Walker | null {
  const short = (letters: string): boolean => args.some((a) => /^-[a-zA-Z0-9]+$/.test(a) && [...letters].some((l) => a.slice(1).includes(l)));
  const long = (...names: string[]): boolean => args.some((a) => names.includes(a.split("=")[0]!));
  const valueOf = (option: RegExp): string[] =>
    args.flatMap((a, i) => (option.test(a) ? [args[i + 1] ?? ""] : option.test(a.split("=")[0]!) && a.includes("=") ? [a.slice(a.indexOf("=") + 1)] : []));
  const positional = (skipValueOf: RegExp): string[] => args.filter((a, i) => !a.startsWith("-") && !skipValueOf.test(args[i - 1] ?? ""));
  const excludes = valueOf(/^(--exclude(-dir)?|--ignore|--ignore-dir|-I|-Exclude)$/).concat(valueOf(/^(-g|--glob|--iglob)$/).filter((g) => g.startsWith("!")).map((g) => g.slice(1)));
  const walker = (starts: string[], hidden = true, depth = Infinity): Walker => ({ starts: starts.length ? starts : ["."], excludes, hidden, depth });
  const patternGiven = long("--regexp", "--file", "--files") || args.some((a) => /^-[ef]$/.test(a));
  const VALUED = /^(-[efmABCdDgtTj]|--regexp|--file|--glob|--iglob|--type|--exclude|--exclude-dir|--include|--max-count|--context)$/;
  if (/^(grep|egrep|fgrep|zgrep)$/.test(name)) {
    if (!short("rR") && !long("--recursive", "--dereference-recursive")) return null;
    return walker(positional(VALUED).slice(patternGiven ? 0 : 1));
  }
  if (/^(rg|ag|ack|fd|fdfind)$/.test(name)) {
    // These skip hidden names unless told otherwise.
    const all = long("--hidden", "--unrestricted", "--no-hidden") || args.some((a) => (name === "rg" ? /^-[a-zA-Z]*(\.|uu)/.test(a) : /^-[a-zA-Z]*[Hu]/.test(a)));
    const fd = name.startsWith("fd");
    // `rg x` with something piped in reads that, not the folder.
    const free = positional(VALUED);
    if (piped && free.length <= (patternGiven ? 0 : 1)) return null;
    return walker(free.slice(patternGiven ? 0 : fd && !free.length ? 0 : 1), all);
  }
  if (name === "find") {
    const starts: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (/^-[HLPO]/.test(a) && !starts.length) continue;
      if (a.startsWith("-") || a === "!" || a === "(") break;
      starts.push(a);
    }
    const pruned = args.flatMap((a, i) =>
      /^-(i?path|i?name|i?wholename)$/.test(a) && (args[i + 2] === "-prune" || args[i - 1] === "-not" || args[i - 1] === "!") ? [args[i + 1] ?? ""] : []);
    // Folder names are not content: `-type d` with nothing that acts on them or turns the test around.
    if (alone && args.some((a, i) => a === "-type" && args[i + 1] === "d") && !args.some((a) => /^(!|-not|-o|-or|\(|,|-exec|-execdir|-ok|-okdir|-fls|-fprintf?)$/.test(a))) return null;
    const depth = Number(valueOf(/^-maxdepth$/)[0] ?? Infinity);
    // A plain `find -name X` prints names only, and only those: harmless when nothing protected is called X.
    const plain = !args.some((a) => /^(-o|-or|\(|,|-exec|-execdir|-ok|-okdir|-fls|-fprintf?)$/.test(a));
    const names = args.flatMap((a, i) => (/^-i?name$/.test(a) && args[i - 1] !== "-not" && args[i - 1] !== "!" ? [args[i + 1] ?? ""] : []));
    return { ...walker(starts, true, depth), excludes: pruned, only: plain ? names : [] };
  }
  if (name === "ls" || name === "tree") {
    const recursive = name === "tree" ? true : short("R") || long("--recursive");
    if (!recursive) return null;
    return walker(positional(/^-[ILP]$/), short("aA") || long("--all", "--almost-all"));
  }
  if (/^(tar|bsdtar|gtar)$/.test(name)) {
    const first = args[0] ?? "";
    if (!(/^-?[a-zA-Z]*c/.test(first) && !first.startsWith("--")) && !long("--create") && !short("c")) return null;
    return walker(positional(/^(-[a-zA-Z]*[fCX]|[a-zA-Z]*f|--file|--directory|--exclude)$/).filter((a) => a !== first || a.startsWith("-")));
  }
  if (name === "zip" || name === "7z") {
    if (name === "zip" && !short("r") && !long("--recurse-paths")) return null;
    if (name === "7z" && args[0] !== "a") return null;
    return walker(positional(/^-x$/).slice(name === "zip" ? 1 : 2));
  }
  if (name === "diff") {
    // Between two folders it prints what differs, one level down without `-r`. `-I` is a regex of lines, not a name left out.
    const deep = short("r") || long("--recursive");
    return { ...walker(positional(/^(-[xXUCWILS]|--exclude|--label)$/), true, deep ? Infinity : 1), excludes: valueOf(/^(-x|--exclude)$/) };
  }
  if (/^(cp|scp|rsync)$/.test(name)) {
    if (!short(name === "rsync" ? "ra" : "raR") && !long("--recursive", "--archive")) return null;
    return walker(positional(/^(-[ieF]|--exclude|--include|--rsh)$/).slice(0, -1));
  }
  if (/^(get-childitem|gci|dir|copy-item|compress-archive)$/i.test(name) || (name === "findstr" && args.some((a) => /^\/s$/i.test(a)))) {
    if (name !== "findstr" && !args.some((a) => /^-r(ecurse)?$|^-rec|^-s$|^\/s$/i.test(a)) && !/^compress-archive$/i.test(name)) return null;
    const named = valueOf(/^-(Path|LiteralPath)$/i);
    const free = args.filter((a, i) => !a.startsWith("-") && !/^\/[a-z]$/i.test(a) && !/^-(Filter|Include|Exclude|Depth|Destination|DestinationPath)$/i.test(args[i - 1] ?? ""));
    return walker(named.length ? named : free.slice(name === "findstr" ? 1 : 0, /^(copy-item)$/i.test(name) ? 1 : undefined), true);
  }
  return null;
}

/** Every name in and below a folder; null when there are too many to tell. */
function namesUnder(path: string, out: string[] = [], depth = 0): string[] | null {
  for (const name of list(path)) {
    if (out.push(name) > 500 || depth > 8) return null;
    if (namesUnder(join(path, name), out, depth + 1) === null) return null;
  }
  return out;
}

/** Could the walk print anything of this protected item? */
function prints(w: Walker, from: string, rel: string[]): boolean {
  if (!w.only?.length) return true;
  const below = namesUnder(join(walk(from, []).real, ...rel));
  return below === null || [...rel, ...below].some((name) => w.only!.every((pattern) => nameTest(pattern).test(name)));
}

/** Does a walk from one of the starts meet a protected item it does not leave out? */
function walkReaches(w: Walker, dirs: string[], items: Item[], seen: Seen): boolean {
  const left = w.excludes.map((e) => e.replace(/[\\/]\*{0,2}$/, "")).filter(Boolean);
  return w.starts.some((start) => dirs.some((dir) =>
    once(seen, seen.below, under(dir, start), BELOW_COST, [[]], () => protectedBelow(under(dir, start), items)).some((rel) => {
      if (rel.length === 0) return true;
      if (!w.hidden && rel.some((r) => r.startsWith("."))) return false;
      if (rel.length > w.depth || !prints(w, under(dir, start), rel)) return false;
      return !left.some((pattern) => {
        const tail = parts(pattern).pop() ?? "";
        return tail !== "*" && tail !== "**" && rel.some((r) => nameTest(tail).test(r));
      });
    })));
}

function judge(line: string, dirs: string[], bindings: Bindings, items: Item[], seen: Seen, depth: number, used: boolean): boolean {
  // Where a walk starts is the folder of the last `cd`; a plain word may still be meant from any folder the line has been in.
  let current = dirs[dirs.length - 1]!;
  const commands = commandsOf(line);
  for (const [at, command] of commands.entries()) {
    const piped = command.piped;
    const fed = at > 0 && commands[at - 1]!.piped;
    const xargs = replaced(command.words);
    const words = xargs
      ? command.words.map((w, i) => (i < xargs.from || !w.text.includes(xargs.mark) ? w : { ...w, text: w.text.replaceAll(xargs.mark, "*"), raw: w.raw.replaceAll(xargs.mark, "*") }))
      : command.words;
    // Substitutions run first, wherever they sit, and their output is used.
    for (const w of [...words, ...command.redirects]) {
      for (const sub of w.subs) if (depth < 4 && judge(sub, [...dirs], new Map(bindings), items, seen, depth + 1, true)) return true;
    }
    let first = 0;
    for (; first < words.length; first++) {
      const text = words[first]!.text;
      const assign = /^(\w+)\+?=([\s\S]*)$/.exec(text);
      if (assign) {
        const found = values(assign[2]!, bindings);
        bindings.set(assign[1]!, found);
        if (found.some((v) => pathReaches(v, dirs, items, seen))) return true;
      } else if (!WRAPPERS.test(baseName(text)) && !(first > 0 && /^(-|\d+[smhd]?$)/.test(text)) && !(xargs && first < xargs.from) && !/^(export|local|declare|readonly|set)$/.test(text)) break;
    }
    // PowerShell: `$x = "..."`.
    const ps = /^\$(?:env:)?(\w+)$/.exec(words[first]?.text ?? "");
    if (ps && words[first + 1]?.text === "=") bindings.set(ps[1]!, words.slice(first + 2).flatMap((w) => values(w.raw, bindings)));
    const name = baseName(values(words[first]?.text ?? "", bindings)[0] ?? "");
    const rest = words.slice(first + 1);
    if (name === "for" && rest[1]?.text === "in") {
      // Names that come out of a substitution are unknown: any name.
      bindings.set(rest[0]!.text, rest.slice(2).flatMap((w) => (w.subs.length ? ["*"] : values(w.text, bindings))));
    }
    const args = rest.flatMap((w) => {
      const own = values(w.text, bindings);
      return WINDOWS && w.raw !== w.text && w.raw.includes("\\") ? [...own, ...values(w.raw, bindings)] : own;
    });

    if (CHANGE_DIR.test(name)) {
      const to = args.filter((a) => !/^(-[LPe@]*|--|-(Path|LiteralPath))$/i.test(a));
      for (const target of to.length ? to : [userHome()]) {
        if (pathReaches(target, dirs, items, seen)) return true;
        // Every folder the line has been in stays one a later word may start from.
        for (const dir of [...dirs].slice(0, 8)) {
          const there = under(dir, target);
          if (dirs.length < MAX_DIRS && !dirs.includes(there)) dirs.push(there);
        }
        current = under(current, target);
      }
      continue;
    }

    const here = [...dirs];
    const from = [current];
    // `env` is stepped over as a wrapper, so its own `-C` is looked for in the whole command.
    const wrapped = words.slice(0, first).some((w) => baseName(w.text) === "env");
    if (wrapped || HAS_DIR_OPTION.test(name)) {
      const given = wrapped ? words.flatMap((w) => values(w.text, bindings)) : args;
      for (const [i, a] of given.entries()) {
        const m = /^(?:-C|--directory|--chdir|--work-tree|--git-dir|--cwd)(?:=(.*))?$/.exec(a) ?? /^-C(.+)$/.exec(a);
        const to = m ? m[1] ?? given[i + 1] : undefined;
        if (!to) continue;
        for (const dir of dirs.slice(0, 8)) {
          const there = under(dir, to);
          if (here.length < MAX_DIRS * 2 && !here.includes(there)) here.push(there);
        }
        if (from.length < MAX_DIRS) from.push(under(current, to));
      }
    }

    const quiet = depth === 0 && !used && onlyNames(commands);
    // One level of `find`, like `ls` and `du`, only names what is there.
    const names = quiet && (name === "ls" || name === "du" || (name === "find" && args.some((a, i) => a === "-maxdepth" && /^[01]$/.test(args[i + 1] ?? ""))));
    const walker = names && name !== "ls" ? null : recursion(name, args, fed, quiet);
    if (walker && walkReaches(walker, from, items, seen)) return true;

    const isShell = SHELLS.test(name) || name === "eval";
    for (const body of command.heredocs) {
      if (isShell) {
        if (depth < 4 && judge(body, [...here], new Map(bindings), items, seen, depth + 1, false)) return true;
      } else if (INTERPRETERS.test(name)) {
        if (codeReaches(body, here, bindings, items, seen)) return true;
      }
    }

    // What `echo` only prints is read by nobody.
    const prints = /^(echo|printf|write-output|write-host)$/i.test(name) && !used && !piped;
    const programs = programWords(name, rest);
    const interpreted = words.some((w) => INTERPRETERS.test(baseName(w.text)));
    // The first word of a search is what it looks for.
    let pattern = /^(grep|egrep|fgrep|rg|ag|ack)$/.test(name) && !args.some((a) => /^(-[ef]|--regexp|--file|--files)$/.test(a));
    const judged = [...words.slice(0, first + 1), ...rest, ...command.redirects];
    for (const [i, w] of judged.entries()) {
      const redirected = i >= words.length;
      if (!redirected && i < first) continue;
      const before = redirected ? "" : judged[i - 1]?.text ?? "";
      const text = w.text;
      if (!redirected && i > first) {
        if (prints) continue;
        if (pattern && !text.startsWith("-") && !/^-[ABCm]$/.test(before)) { pattern = false; continue; }
        if (PATTERN_OPTION.test(before) || PATTERN_OPTION.test(text.split("=")[0]!) || TEXT_OPTION.test(before)) continue;
        if (KEY_USERS.test(name) && (before === "-i" || before === "-F" || /^(-o)?IdentityFile=/i.test(text) || name === "ssh-add")) continue;
        // A line of code handed to another shell.
        if (depth < 4 && ((isShell && (/^-\w*c$|^-command$/i.test(before) || name === "eval")) || /\s/.test(text) && /^GIT_SSH_COMMAND=/.test(text))) {
          if (judge(values(text, bindings)[0]!, [...here], new Map(bindings), items, seen, depth + 1, used)) return true;
          continue;
        }
      }
      if (NO_CONTENT.test(name) && !redirected) continue;
      // A plain listing of the key folder shows names, no key.
      if (name === "ls" && !walker && !redirected && /(^|[\\/])\.ssh[\\/]?$/.test(text)) continue;
      // Listed or measured, never opened.
      if (names && !walker && !redirected) continue;
      if (/^g?sed$/.test(name) && !redirected && i > first && sedFiles(text).some((file) => pathReaches(file, here, items, seen))) return true;
      if (interpreted && !programs.has(w) && /^(-[a-zA-Z]*[ecpEr]|--eval|--print|eval)$/.test(before) && codeReaches(text, here, bindings, items, seen)) return true;
      const texts = WINDOWS && w.raw !== w.text ? [w.text, w.raw] : [w.text];
      for (const value of texts.flatMap((t) => values(t, bindings))) {
        // The word, an option with its value attached, and its parts (`--file=x`, `<x`, `x:/y`, code in quotes).
        const pieces = new Set([value, value.replace(/^-\w(?=[~/.$])/, ""), ...value.split(/[=()<>`@,'"]|(?<!(?:^|[=@'"(<])[a-zA-Z]):/)]);
        for (const piece of pieces) if (!(programs.has(w) && GLOB.test(piece)) && pathReaches(piece, here, items, seen)) return true;
      }
    }
  }
  return false;
}

/** The line without the bodies of heredocs that are only data. */
function measured(command: string): number {
  if (command.length <= MAX_LINE) return command.length;
  let size = 0;
  let end: string | null = null;
  for (const line of command.split("\n")) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    size += line.length + 1;
    if (size > MAX_LINE) break;
    const opener = line.includes("<<<") ? null : /<<-?\s*['"\\]?([\w.-]+)/.exec(line);
    if (opener && !/\b(ba|z|da|k)?sh\b|\b(pwsh|powershell|eval)\b/.test(line)) end = opener[1]!;
  }
  return size;
}

/** Why this line must not run in `cwd`, or null. */
export function shellRefusal(command: string, cwd: string): string | null {
  if (measured(command) > MAX_LINE) return REASON_TOO_LONG;
  const items = protectedItems();
  if (walk(isAbsolute(cwd) ? cwd : resolve(cwd), items).reaches) return REASON_PROTECTED;
  const home = userHome();
  const bindings: Bindings = new Map([
    ["HOME", [home]], ["USERPROFILE", [home]], ["PWD", [cwd]],
    ["TOPICS_HOME", [process.env.TOPICS_HOME || join(home, ".topics")]],
  ]);
  const seen: Seen = { reach: new Map(), below: new Map(), spent: 0 };
  if (!judge(command, [cwd], bindings, items, seen, 0, false)) return null;
  return seen.spent > MAX_LOOKUPS ? REASON_TOO_LONG : REASON_PROTECTED;
}

/** Why this tool call of a CLI must not run, or null. */
export function toolRefusal(tool: string, input: Record<string, unknown>, cwd: string): string | null {
  const text = (key: string): string => (typeof input[key] === "string" ? (input[key] as string) : "");
  if (/^(Bash|PowerShell|Monitor|mcp__topics__run_command|shell|exec_command)$/.test(tool)) {
    const own = text("cwd");
    return text("command") ? shellRefusal(text("command"), own ? resolve(cwd, own) : cwd) : null;
  }
  const items = protectedItems();
  const given = [text("file_path"), text("notebook_path"), text("path")].filter(Boolean);
  const paths = given.map((p) => under(cwd, p.replace(/^~(?=$|[\\/])/, () => userHome())));
  if ((tool === "Grep" || tool === "Glob") && !text("path")) paths.push(cwd);
  if (paths.some((p) => walk(p, items).reaches)) return REASON_PROTECTED;
  // A content search from above would print them. The secrets folder alone is left out by the CLI's own deny rule.
  if (tool === "Grep" && paths.some((p) => protectedBelow(p, items).some((rel) => !rel.includes(SECRET_FOLDER)))) return REASON_PROTECTED;
  return null;
}

/** As a hook: the call on stdin, exit 2 and the reason on stderr to refuse it. */
export async function runHook(): Promise<void> {
  let data: { tool_name?: unknown; tool_input?: unknown; cwd?: unknown };
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return;
  }
  const input = (data.tool_input ?? {}) as Record<string, unknown>;
  const reason = toolRefusal(String(data.tool_name ?? ""), input, String(data.cwd ?? process.cwd()));
  if (reason) {
    process.stderr.write(reason);
    process.exitCode = 2;
  }
}

// No top-level await: modules that `require()` this graph would fail to load.
if (import.meta.main) void runHook();
