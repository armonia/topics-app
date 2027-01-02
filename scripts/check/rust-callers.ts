/**
 * WHICH RUST CODE NO PROGRAM REACHES.
 *
 * The server was translated crate by crate, each with its own tests, and three times a piece was
 * complete, tested and called by nobody: "Needs you" lit only at boot, the comment lines WebKit
 * needs were never sent. The compiler says nothing: to it a `pub fn` is always used by someone.
 *
 * This reads the sources and walks from the `main` of every program a person runs. A function is
 * reached when code already reached names it, and, for a method, when its type is reached too: a
 * `touch` called on something else does not save the `touch` of a type nobody builds.
 *
 * It resolves names, not paths, so it can miss a dark function whose name another one shares; it
 * does not invent any, save for calls written by a macro.
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export interface RustFn {
  /** `crate::Type::name`, or `crate::name`. */
  id: string;
  name: string;
  owner: string | null;
  crate: string;
  file: string;
  line: number;
  isPublic: boolean;
  /** Written in an `impl Trait for`, or declared by a trait. */
  viaTrait: string | null;
}

interface Item {
  fn: RustFn | null;
  /** What makes it reachable: the names one of which must be reached. */
  name: string;
  owner: string | null;
  trait: string | null;
  crate: string;
  mentions: Set<string>;
  isRoot: boolean;
}

interface Token { text: string; line: number; kind: "word" | "mark" | "text" }

const WORD = /[\p{L}\p{N}_]/u;

/** Words, marks and string literals; comments and lifetimes are gone. */
export function tokens(source: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  const n = source.length;
  const skipTo = (end: number) => { for (; i < end; i++) if (source[i] === "\n") line++; };
  while (i < n) {
    const c = source[i]!;
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && source[i + 1] === "/") { const e = source.indexOf("\n", i); i = e < 0 ? n : e; continue; }
    if (c === "/" && source[i + 1] === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (source.startsWith("/*", j)) { depth++; j += 2; }
        else if (source.startsWith("*/", j)) { depth--; j += 2; }
        else j++;
      }
      skipTo(j);
      continue;
    }
    const raw = /^(?:b|c)?r(#*)"/.exec(source.slice(i, i + 12));
    if (raw) {
      const close = `"${raw[1]}`;
      const from = i + raw[0].length;
      const end = source.indexOf(close, from);
      const stop = end < 0 ? n : end + close.length;
      out.push({ text: source.slice(from, end < 0 ? n : end), line, kind: "text" });
      skipTo(stop);
      continue;
    }
    if (c === '"' || ((c === "b" || c === "c") && source[i + 1] === '"')) {
      let j = i + (c === '"' ? 1 : 2);
      const from = j;
      while (j < n && source[j] !== '"') j += source[j] === "\\" ? 2 : 1;
      out.push({ text: source.slice(from, j), line, kind: "text" });
      skipTo(j + 1);
      continue;
    }
    if (c === "'" || (c === "b" && source[i + 1] === "'")) {
      const literal = /^b?'(?:\\(?:u\{[^}]*\}|x..|.)|[^\\'])'/su.exec(source.slice(i, i + 16));
      if (literal) { skipTo(i + literal[0].length); continue; }
      // A lifetime or a loop label.
      i++;
      while (i < n && WORD.test(source[i]!)) i++;
      continue;
    }
    if (WORD.test(c)) {
      let j = i;
      while (j < n && WORD.test(source[j]!)) j++;
      out.push({ text: source.slice(i, j), line, kind: "word" });
      i = j;
      continue;
    }
    out.push({ text: c, line, kind: "mark" });
    i++;
  }
  return out;
}

const OPEN: Record<string, string> = { "{": "}", "(": ")", "[": "]" };

/** The index after the bracket that closes the one at `at`. */
function closing(list: Token[], at: number): number {
  let depth = 0;
  for (let i = at; i < list.length; i++) {
    const t = list[i]!;
    if (t.kind !== "mark") continue;
    if (t.text in OPEN) depth++;
    else if (t.text === "}" || t.text === ")" || t.text === "]") { depth--; if (depth === 0) return i + 1; }
  }
  return list.length;
}

const isTestAttribute = (text: string) =>
  /^cfg \( (?:(?:all|any) \( )?(?:test|feature = "(?:fake|testing|test-support|driver)")/.test(text) || /^(?:\w+ : : )?test\b/.test(text);

/** The files `#[cfg(test)] mod x;` names, as the module names of a file. */
/** A trait, or one `impl` of a trait, with what each of its functions answers. */
export interface Hooks { trait: string; crate: string; file: string; /** name -> its line, and whether it can only answer "nothing" (`null`: no body). */ functions: Map<string, { line: number; empty: boolean | null }> }

export interface ParsedFile { items: Item[]; testModules: string[]; aliases: [string, string][]; ports: Hooks[]; impls: Hooks[] }

const NOTHING = new Set(["None", "false", "Ok", "Vec", "String", "HashMap", "HashSet", "BTreeMap", "Map", "new", "Default", "default", "0", "0.0", "Value", "serde_json", "Null", "Box", "pin", "async", "move", "std", "future", "ready"]);

/** `{}`, `{ None }`, `{ Ok(Vec::new()) }`, `{ let _ = id; false }`: whoever asks always hears "no" or "nothing". */
function saysNothing(body: Token[]): boolean {
  let rest = body;
  while (rest[0]?.text === "let" && rest[1]?.text === "_") {
    const end = rest.findIndex((t) => t.text === ";");
    // `let _ = (id, at);` only silences a warning; `let _ = db.execute(…);` does the work.
    if (rest.slice(3, end).some((t, i, all) => t.text === "." || t.text === "!" || (t.text === "(" && all[i - 1]?.kind === "word"))) return false;
    rest = rest.slice(end + 1);
  }
  return rest.every((t) => (t.kind === "word" ? NOTHING.has(t.text) : t.kind === "mark" && !["|", "!", "?"].includes(t.text)));
}

export function parseFile(source: string, file: string, crate: string): ParsedFile {
  const list = tokens(source);
  const parsed: ParsedFile = { items: [], testModules: [], aliases: [], ports: [], impls: [] };
  const words = (from: number, to: number, into = new Set<string>()) => {
    let attribute = 0;
    for (let i = from; i < to; i++) {
      const t = list[i]!;
      if (t.kind === "mark" && t.text === "#" && list[i + 1]?.text === "[") attribute = closing(list, i + 1);
      if (t.kind === "word") into.add(t.text);
      // `#[serde(default = "f")]` on a field: a call written as text.
      else if (t.kind === "text" && i < attribute) for (const w of t.text.match(/\w+/g) ?? []) into.add(w);
    }
    return into;
  };

  const walk = (from: number, to: number, owner: string | null, trait: string | null, hooks: Hooks | null = null) => {
    let i = from;
    while (i < to) {
      let test = false;
      const attributes = new Set<string>();
      // Attributes: a name in `#[serde(default = "f")]` is a call written as text.
      while (i < to && list[i]!.text === "#" && list[i]!.kind === "mark") {
        const bracket = list[i + 1]?.text === "!" ? i + 2 : i + 1;
        const end = closing(list, bracket);
        const text = list.slice(bracket + 1, end - 1).map((t) => (t.kind === "text" ? `"${t.text}"` : t.text)).join(" ");
        if (isTestAttribute(text)) test = true;
        for (let k = bracket; k < end; k++) for (const w of list[k]!.text.match(/\w+/g) ?? []) attributes.add(w);
        i = end;
      }
      if (i >= to) break;
      const start = i;
      let isPublic = false;
      if (list[i]!.text === "pub") {
        i++;
        if (list[i]?.text === "(") i = closing(list, i);
        else isPublic = true;
      }
      while (i < to && ["default", "async", "unsafe", "const", "extern", "auto"].includes(list[i]!.text)) {
        const next = list[i + 1];
        if (list[i]!.text === "const" && next && !["fn", "async", "unsafe", "extern"].includes(next.text)) break;
        i++;
        if (list[i]?.kind === "text") i++;
      }
      const head = list[i];
      if (!head) break;
      const add = (name: string, end: number, extra: Partial<Item> = {}) => {
        if (test) return;
        const mentions = words(i, end, new Set(attributes));
        parsed.items.push({ fn: null, name, owner, trait, crate, mentions, isRoot: false, ...extra });
      };
      const untilBody = (at: number): number => {
        // The `{` of the body or the `;`, past generics, arguments and where clauses.
        let k = at;
        while (k < to) {
          const t = list[k]!;
          if (t.kind === "mark" && (t.text === "{" || t.text === ";")) return k;
          k = t.kind === "mark" && (t.text === "(" || t.text === "[") ? closing(list, k) : k + 1;
        }
        return to;
      };
      if (head.text === "mod" && list[i + 1]?.kind === "word") {
        const name = list[i + 1]!.text;
        if (list[i + 2]?.text === ";") { if (test) parsed.testModules.push(name); i += 3; continue; }
        const end = closing(list, i + 2);
        if (!test) walk(i + 3, end - 1, null, null);
        i = end;
        continue;
      }
      if (head.text === "use") {
        const end = untilSemicolon(list, i, to);
        for (let k = i; k < end; k++) if (list[k]!.text === "as" && list[k + 1]?.kind === "word" && list[k + 1]!.text !== "_") parsed.aliases.push([list[k + 1]!.text, list[k - 1]!.text]);
        i = end;
        continue;
      }
      if (head.text === "fn") {
        const name = list[i + 1]!.text;
        const body = untilBody(i + 2);
        const end = list[body]?.text === "{" ? closing(list, body) : body + 1;
        const id = [crate, owner, name].filter(Boolean).join("::");
        const fn: RustFn = { id, name, owner, crate, file, line: head.line, isPublic: isPublic || trait !== null, viaTrait: trait };
        if (!test) {
          const mentions = words(i + 2, end, new Set(attributes));
          const called = list.slice(start, i).some((t) => t.kind === "text") || attributes.has("no_mangle") || attributes.has("export_name");
          parsed.items.push({ fn, name, owner, trait, crate, mentions, isRoot: called });
          // Written once per system (`#[cfg(unix)]`), it is empty only where every copy is.
          const empty = list[body]?.text === "{" ? saysNothing(list.slice(body + 1, end - 1)) : null;
          hooks?.functions.set(name, { line: head.line, empty: empty && (hooks.functions.get(name)?.empty ?? true) });
        }
        i = end;
        continue;
      }
      if (head.text === "impl" || head.text === "trait") {
        const body = untilBody(i + 1);
        const end = list[body]?.text === "{" ? closing(list, body) : body + 1;
        if (test) { i = end; continue; }
        const signature = list.slice(i + 1, body);
        let ownerName: string;
        let traitName: string | null = null;
        if (head.text === "trait") {
          ownerName = list[i + 1]!.text;
          traitName = ownerName;
          parsed.items.push({ fn: null, name: ownerName, owner: null, trait: null, crate, mentions: words(i + 2, body), isRoot: false });
        } else {
          const flat = topLevel(signature);
          const forAt = flat.findIndex((t) => t.text === "for");
          const typeWords = (forAt < 0 ? flat : flat.slice(forAt + 1)).slice(0, whereAt(forAt < 0 ? flat : flat.slice(forAt + 1)));
          ownerName = lastPathWord(typeWords) ?? "?";
          if (forAt >= 0) traitName = lastPathWord(flat.slice(0, forAt)) ?? "?";
          // A type is known by whoever implements for it: `impl Port for App` brings `Port` along.
        }
        const own: Hooks | null = traitName ? { trait: traitName, crate, file, functions: new Map() } : null;
        if (own) (head.text === "trait" ? parsed.ports : parsed.impls).push(own);
        walk(body + 1, end - 1, ownerName, traitName, own);
        // What the header names (bounds, the trait) is reached with the type.
        parsed.items.push({ fn: null, name: ownerName, owner: null, trait: null, crate, mentions: words(i + 1, body), isRoot: false });
        i = end;
        continue;
      }
      if (["struct", "enum", "union"].includes(head.text) && list[i + 1]?.kind === "word") {
        const name = list[i + 1]!.text;
        const body = untilBody(i + 2);
        let end = list[body]?.text === "{" ? closing(list, body) : body + 1;
        if (list[body]?.text === "{" && list[end]?.text === ";") end++;
        add(name, end);
        i = end;
        continue;
      }
      if (["type", "const", "static"].includes(head.text)) {
        const at = list[i + 1]?.text === "mut" ? i + 2 : i + 1;
        const end = untilSemicolon(list, i, to);
        add(list[at]?.text ?? "_", end, list[at]?.text === "_" ? { isRoot: true } : {});
        i = end;
        continue;
      }
      if (head.text === "macro_rules") {
        const end = closing(list, i + 3);
        add(list[i + 2]!.text, end);
        i = end;
        continue;
      }
      if (head.kind === "word" && list[i + 1]?.text === "!") {
        // `thread_local! { static X … }`: what it makes is named by whoever uses it.
        const end = closing(list, i + 2);
        const made = list.slice(i, end).findIndex((t) => ["static", "struct", "fn"].includes(t.text));
        const name = made < 0 ? null : list[i + made + 1]?.text;
        add(name ?? "_", end, name ? {} : { isRoot: true });
        i = end;
        continue;
      }
      // `extern crate`, a lone `;`, whatever a macro left.
      i = start === i ? i + 1 : Math.max(i, start + 1);
    }
  };
  walk(0, list.length, null, null);
  return parsed;
}

function untilSemicolon(list: Token[], at: number, to: number): number {
  let k = at;
  while (k < to) {
    const t = list[k]!;
    if (t.kind === "mark" && t.text === ";") return k + 1;
    k = t.kind === "mark" && t.text in OPEN ? closing(list, k) : k + 1;
  }
  return to;
}

/** The tokens outside `<…>`. */
function topLevel(list: Token[]): Token[] {
  const out: Token[] = [];
  let depth = 0;
  list.forEach((t, i) => {
    if (t.kind === "mark" && t.text === "<") { depth++; return; }
    if (t.kind === "mark" && t.text === ">" && list[i - 1]?.text !== "-") { depth = Math.max(0, depth - 1); return; }
    if (depth === 0) out.push(t);
  });
  return out;
}

const whereAt = (list: Token[]) => { const at = list.findIndex((t) => t.text === "where"); return at < 0 ? list.length : at; };

function lastPathWord(list: Token[]): string | null {
  const found = list.filter((t) => t.kind === "word" && !["dyn", "mut", "const", "where"].includes(t.text));
  // `Arc<App>` leaves `Arc`: the outer type is what the methods hang from.
  return found.at(-1)?.text ?? null;
}

export interface Crate { name: string; dir: string; /** Names of the crates it can call. */ uses: Set<string>; files: string[] }

export interface Scan { all: RustFn[]; dark: RustFn[]; /** Dark functions no other dark function names: where a chain starts. */ heads: Set<RustFn>; /** Functions of a trait the product asks, and nobody wired. */ unwired: RustFn[] }

/** `mains`: the files whose `main` a person's program starts from. */
export function scan(crates: Crate[], mains: Set<string>, read: (file: string) => string): Scan {
  const items: Item[] = [];
  const alias = new Map<string, Set<string>>();
  const ports: Hooks[] = [];
  const impls: Hooks[] = [];
  for (const crate of crates) {
    const parsed = new Map<string, ParsedFile>();
    for (const file of crate.files) parsed.set(file, parseFile(read(file), file, crate.name));
    const dropped = new Set<string>();
    for (const [file, one] of parsed) {
      const stem = file.replace(/\.rs$/, "");
      const base = /(?:^|\/)(?:mod|lib|main)$/.test(stem) ? dirname(file) : stem;
      for (const name of one.testModules) dropped.add(join(base, name));
    }
    for (const [file, one] of parsed) {
      if ([...dropped].some((d) => file === `${d}.rs` || file.startsWith(`${d}/`))) continue;
      for (const item of one.items) {
        if (item.name === "main" && !item.owner && mains.has(file)) item.isRoot = true;
        items.push(item);
      }
      ports.push(...one.ports);
      for (const impl of one.impls) impls.push({ ...impl, trait: one.aliases.find(([as]) => as === impl.trait)?.[1] ?? impl.trait });
      for (const [as, of] of one.aliases) alias.set(as, (alias.get(as) ?? new Set()).add(of));
    }
  }
  const traits = new Set(items.filter((i) => i.fn && i.trait === i.owner && i.trait).map((i) => i.trait!));
  const reaches = new Map<string, Set<string>>();
  for (const to of crates) reaches.set(to.name, new Set(crates.filter((c) => c.name === to.name || c.uses.has(to.name)).map((c) => c.name)));

  // name -> the crates whose reached code names it.
  const named = new Map<string, Set<string>>();
  const waiting = new Map<string, Item[]>();
  const live = new Set<Item>();
  const isNamed = (name: string, crate: string) => {
    const from = named.get(name);
    if (!from) return false;
    const can = reaches.get(crate)!;
    for (const c of from) if (can.has(c)) return true;
    return false;
  };
  const primitive = /^(?:\?|str|String|Vec|Option|Result|Box|Arc|Rc|bool|[iuf]\d+|usize|isize|char|Fn|FnMut|F|T)$/;
  const isLive = (item: Item): boolean => {
    if (item.isRoot) return true;
    if (item.owner && !primitive.test(item.owner) && !isNamed(item.owner, item.crate)) return false;
    // A trait of somebody else calls its methods from code that is not here.
    if (item.trait && !traits.has(item.trait)) return true;
    // Its own trait: whoever declares it calls it, and that crate stands below this one.
    return item.trait ? named.has(item.name) : isNamed(item.name, item.crate);
  };
  const queue: Item[] = [];
  const consider = (item: Item) => { if (!live.has(item) && isLive(item)) { live.add(item); queue.push(item); } };
  for (const item of items) {
    for (const key of new Set([item.name, item.owner ?? item.name])) (waiting.get(key) ?? waiting.set(key, []).get(key)!).push(item);
  }
  items.forEach(consider);
  const say = (name: string, crate: string) => {
    const from = named.get(name) ?? named.set(name, new Set()).get(name)!;
    if (from.has(crate)) return;
    from.add(crate);
    waiting.get(name)?.forEach(consider);
    alias.get(name)?.forEach((of) => say(of, crate));
  };
  for (let item = queue.pop(); item; item = queue.pop()) for (const word of item.mentions) say(word, item.crate);

  const all = items.filter((i) => i.fn).map((i) => i.fn!);
  const dark = items.filter((i) => i.fn && !live.has(i));
  const heads = new Set<RustFn>();
  for (const item of dark) if (!dark.some((other) => other !== item && other.mentions.has(item.name) && other.fn!.name !== item.name)) heads.add(item.fn!);
  const asked = new Map(items.filter((i) => i.fn && i.trait === i.owner && live.has(i)).map((i) => [`${i.crate}::${i.trait}::${i.name}`, i.fn!]));
  return { all, dark: dark.map((i) => i.fn!), heads, unwired: unwired(ports, impls, (port, name) => asked.get(`${port.crate}::${port.trait}::${name}`) ?? null, (from, to) => reaches.get(to)!.has(from)) };
}

/**
 * The functions of a trait that answer "no" or "nothing" on their own, and that no `impl` of the
 * product answers for real: the code that asks is complete, and the answer never comes.
 *
 * Two traits may share a name (`Host`, `Ports`): an `impl` belongs to the one that declares all it writes.
 */
function unwired(ports: Hooks[], impls: Hooks[], asked: (port: Hooks, name: string) => RustFn | null, sees: (from: string, to: string) => boolean): RustFn[] {
  const out: RustFn[] = [];
  for (const port of ports) {
    const mine = impls.filter((i) => i.trait === port.trait && sees(i.crate, port.crate) && [...i.functions.keys()].every((name) => port.functions.has(name)));
    // Nobody implements it: the trait itself is dark, and named as such.
    if (mine.length === 0) continue;
    for (const [name, own] of port.functions) {
      const fn = asked(port, name);
      if (fn && mine.every((i) => i.functions.get(name)?.empty ?? own.empty)) out.push(fn);
    }
  }
  return out;
}

/** Folders and files that hold tests, contract drivers and fakes. */
const NOT_PRODUCT = /(?:^|\/)(?:tests|testing|fake|driver|benches|examples|vendor|target|parity)\/|(?:^|\/)(?:\w*_)?tests?\.rs$|(?:^|\/)(?:fake|fakes|drive|drive_round|driver|testing|stand_in|replay|test_\w+)\.rs$/;
/** Named like the contract drivers, and the loop every turn runs in. */
const PRODUCT = new Set(["native/server-chat-api/src/stream/drive.rs"]);
const PROGRAMS_IN_BIN = new Set(["server-rs/src/bin/topics-askpass.rs"]);

/** Every program a person's machine starts that is built from these crates, and the one CI runs on
 *  the built server (`server-rs.yml`): it uses no other crate, so it cannot make server code look reached. */
const MAINS = [
  "server-rs/src/main.rs",
  "server-rs/src/bin/topics-askpass.rs",
  "native/turn-host/src/main.rs",
  "native/server-claude-code/src/bridge/main.rs",
  "native/server-session-replay/src/main.rs",
];

export function cratesOf(root: string, tracked: string[]): Crate[] {
  const manifests = tracked.filter((f) => /^(?:native(?:\/[\w-]+)?|server-rs)\/Cargo\.toml$/.test(f));
  const nameOf = new Map<string, string>();
  const text = new Map<string, string>();
  for (const m of manifests) {
    const body = readFileSync(join(root, m), "utf8");
    text.set(m, body);
    nameOf.set(dirname(m), /^name\s*=\s*"([^"]+)"/m.exec(body)?.[1]?.replaceAll("-", "_") ?? dirname(m));
  }
  return manifests.map((m) => {
    const dir = dirname(m);
    const uses = new Set<string>();
    for (const found of text.get(m)!.matchAll(/path\s*=\s*"([^"]+)"/g)) {
      const name = nameOf.get(relative(root, join(root, dir, found[1]!)));
      if (name) uses.add(name);
    }
    const files = tracked.filter((f) => f.startsWith(`${dir}/src/`) && f.endsWith(".rs") && (PROGRAMS_IN_BIN.has(f) || !/\/src\/bin\//.test(f)) && (PRODUCT.has(f) || !NOT_PRODUCT.test(f)));
    return { name: nameOf.get(dir)!, dir, uses, files };
  });
}

export function scanRepo(root: string): Scan {
  const listed = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "native", "server-rs"], { cwd: root });
  const tracked = listed.stdout.toString().split("\n").filter(Boolean);
  return scan(cratesOf(root, tracked), new Set(MAINS), (file) => readFileSync(join(root, file), "utf8"));
}
