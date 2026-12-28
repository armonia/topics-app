#!/usr/bin/env bun
/**
 * What the Bun server does, item by item, and where each item is in Rust:
 * HTTP routes, agent tools, events, written tables, environment variables,
 * settings columns, periodic work and every source file. Each row carries the
 * Rust line that serves it and the test that exercises it, or a written reason
 * why it is not needed (`inventory-waivers.json`). Where the two servers name a
 * thing differently the pair is read by hand and written in
 * `inventory-matches/*.json` as `file#anchor`: the command finds the anchor
 * again on every run and stops when it is gone.
 *
 *   bun run scripts/rust-port/inventory.ts           # writes inventory.md
 *   bun run scripts/rust-port/inventory.ts --check   # exit 1 while a row is open
 *
 * A row is read from the sources, never typed in: a route counts as proven only
 * when a test that runs against Rust requests a path its matcher accepts, with
 * its method. A literal in Rust is evidence that the item is there, not that it
 * behaves the same: that is what the proof column is for.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface Claim {
  methods: string[] | null;
  kind: "exact" | "pattern" | "prefix" | "regex";
  value: string;
  at: string;
}

export interface Row {
  item: string;
  bun: string;
  rust: string | null;
  proof: string | null;
}

export interface Source {
  file: string;
  lines: string[];
}

/** The line of `check-route-shadowing --all` that names one claim. */
export function readClaim(line: string): Claim | null {
  const found = /^claim\s+\w+ (\S+:\d+) (\S+) (exact|pattern|prefix|regex) (.+?)\s*$/.exec(line);
  if (!found) return null;
  const [, at, methods, kind, value] = found;
  return { at: at!, methods: methods === "ANY" ? null : methods!.split("|"), kind: kind as Claim["kind"], value: value! };
}

/** Does a concrete path fall under this claim? */
export function claimAccepts(claim: Claim, path: string): boolean {
  if (claim.kind === "exact") return path === claim.value;
  if (claim.kind === "prefix") return path.startsWith(claim.value);
  if (claim.kind === "regex") {
    const source = /^\/(.*)\/([a-z]*)$/.exec(claim.value);
    return source ? new RegExp(source[1]!, source[2]).test(path) : false;
  }
  const shape = claim.value.split("/").map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`^${shape.join("/")}$`).test(path);
}

/** The paths a source line asks for, with every placeholder filled in. */
export function pathsIn(line: string): string[] {
  const filled = line.replace(/\$\{[^}]*\}/g, "x1").replace(/\{[A-Za-z0-9_.:]*\}/g, "x1");
  return [...filled.matchAll(/\/(?:api|ws|media|uploads)\b[A-Za-z0-9_\-./%:]*/g)].map((m) => m[0].replace(/[./]+$/, ""));
}

/** The literal segments of a claim, the part a Rust router has to spell. */
export function literalsOf(claim: Claim): string[] {
  const value = claim.kind === "regex" ? claim.value.replace(/^\/|\/[a-z]*$/g, "").replace(/\\\//g, "/") : claim.value;
  return value
    .replace(/\([^()]*\)/g, "*")
    .split("/")
    .map((part) => part.replace(/[\^$?]/g, ""))
    .filter((part) => /^[A-Za-z0-9_\-.]+$/.test(part));
}

export interface Registration {
  template: string;
  /** Null when the call takes any method, or when the line does not say. */
  methods: string[] | null;
  at: string;
}

/**
 * The routes Rust declares: the literal of a `.route(` call with the methods of
 * that call, and any literal that is a whole `/api/...` template (the path
 * tables a loop registers).
 */
export function registrations(sources: Source[]): Registration[] {
  const found: Registration[] = [];
  for (const source of sources) {
    // `let base = "/api/..."` then `format!("{base}/x")`, the way a family of routes is written.
    const bases = new Map<string, string>();
    for (const line of source.lines) {
      const bound = /\blet (\w+) = "(\/api\/[^"]*)"/.exec(line);
      if (bound) bases.set(bound[1]!, bound[2]!);
    }
    const spelled = (line: string) =>
      line.replace(/&?format!\("\{(\w+)\}([^"]*)"\)/g, (whole, name: string, rest: string) =>
        bases.has(name) ? `"${bases.get(name)}${rest.replace(/\{\{/g, "{").replace(/\}\}/g, "}")}"` : whole);
    source.lines.map(spelled).forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return;
      for (const literal of line.matchAll(/"(\/(?:api|ws|media|uploads|public|__daemon)(?:\/[A-Za-z0-9_\-.{}*:]*)*)"/g)) {
        // The call starts on this line or just above, and may end a few lines below.
        const from = [i, i - 1, i - 2].find((n) => n >= 0 && source.lines[n]!.includes(".route("));
        let methods: string[] | null = null;
        if (from !== undefined) {
          const rest = source.lines.slice(i, i + 4).join("\n").slice(line.indexOf(literal[0]) + literal[0].length).split(".route(")[0]!;
          const verbs = [...rest.matchAll(/(?<![A-Za-z0-9_])(?:routing::)?(any|get|post|put|patch|delete)\(/g)].map((m) => m[1]!.toUpperCase());
          if (verbs.length && !verbs.includes("ANY")) methods = [...new Set(verbs)];
        }
        found.push({ template: literal[1]!, methods, at: `${source.file}:${i + 1}` });
      }
    });
  }
  return found;
}

/** The line that declares this route: every literal segment spelled, every method taken. */
export function handlerOf(claim: Claim, declared: Registration[]): string | null {
  const literals = literalsOf(claim);
  const takes = (r: Registration) => !claim.methods || !r.methods || claim.methods.every((m) => r.methods!.includes(m));
  const covers = (r: Registration) => {
    const segments = r.template.split("/");
    // A catch-all would accept anything: every literal of the claim has to be written.
    if (!literals.every((part) => segments.includes(part))) return false;
    const sample = r.template.replace(/\{[^}]*\}/g, "x1").replace(/:[A-Za-z]+/g, "x1");
    return claimAccepts(claim, sample) || literals.length === segments.filter((s) => s && !/[{:*]/.test(s)).length;
  };
  const matches = declared.filter((r) => covers(r) && takes(r));
  const exact = matches.find((r) => claimAccepts(claim, r.template.replace(/\{[^}]*\}/g, "x1").replace(/:[A-Za-z]+/g, "x1")));
  return (exact ?? matches[0])?.at ?? null;
}

export interface Arm {
  method: string;
  tail: string;
  at: string;
  file: string;
}

/** `("POST", "login-state/apply") =>`: how a handler that owns a family of paths picks one. */
export function arms(sources: Source[]): Arm[] {
  const found: Arm[] = [];
  for (const source of sources) {
    source.lines.forEach((line, i) => {
      const arm = /^\s*\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*((?:"[^"]+"\s*\|?\s*)+)\)/.exec(line);
      if (!arm || !line.includes("=>")) return;
      for (const tail of arm[2]!.matchAll(/"([^"]+)"/g)) found.push({ method: arm[1]!, tail: tail[1]!, at: `${source.file}:${i + 1}`, file: source.file });
    });
  }
  return found;
}

/** The arm that serves this route, in a crate that spells the rest of its path. */
export function armOf(claim: Claim, found: Arm[], crateSpells: (file: string, literal: string) => boolean): string | null {
  if (claim.kind === "regex" || !claim.methods) return null;
  const literals = literalsOf(claim);
  const hit = found.find((a) => {
    if (!claim.methods!.includes(a.method) || !claim.value.endsWith(`/${a.tail}`)) return false;
    // The family: the literal before the first parameter, as in `/api/browsers/:id/...`.
    const family = literals[1];
    return family !== undefined && !a.tail.split("/").includes(family) && crateSpells(a.file, family);
  });
  return hit?.at ?? null;
}

/**
 * Where the tests at the foot of a Rust file start, or -1. A `#[cfg(test)]` on
 * a single item in the middle of a file does not end its code.
 */
export function testModuleStart(lines: string[]): number {
  return lines.findIndex((line, i) => {
    if (!line.startsWith("#[cfg(test)]")) return false;
    const at = lines.findIndex((l, n) => n > i && !l.startsWith("#["));
    const next = at < 0 || at > i + 3 ? "" : lines[at]!;
    if (!/^(pub(\([^)]*\))? )?mod \w+/.test(next)) return false;
    // `mod tests;` near the top keeps its code in another file: the items below it are served.
    return !next.trimEnd().endsWith(";") || !lines.slice(at + 1).some((l) => /^(pub(\([^)]*\))? )?(async |unsafe )*(fn|struct|enum|impl|trait|const|static)\b/.test(l));
  });
}

/** What Bun starts on its own when it boots, by the name of the function called. */
export function startupCalls(sources: Source[]): Map<string, string> {
  return collect(sources, /^\s*(?:(?:await|void)\s+)?((?:boot|start|sweep|reconcile|init|restore|resume|load|migrate|seed|purge|recover|install|register|schedule|arm)[A-Z][A-Za-z0-9]*)\(/g);
}

export const snakeCase = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Where a test asks for this route, or null. A method other than GET must be written nearby. */
export function routeProof(claim: Claim, tests: Source[]): string | null {
  const writes = claim.methods?.filter((m) => m !== "GET") ?? [];
  const reads = !claim.methods || claim.methods.includes("GET");
  for (const test of tests) {
    for (let i = 0; i < test.lines.length; i++) {
      if (!pathsIn(test.lines[i]!).some((path) => claimAccepts(claim, path))) continue;
      const near = test.lines.slice(Math.max(0, i - 3), i + 4).join("\n");
      if (reads || writes.some((m) => new RegExp(`\\b${m}\\b`, "i").test(near))) return `${test.file}:${i + 1}`;
    }
  }
  return null;
}

const firstLine = (sources: Source[], wanted: RegExp): string | null => {
  for (const source of sources) {
    const at = source.lines.findIndex((line) => wanted.test(line));
    if (at >= 0) return `${source.file}:${at + 1}`;
  }
  return null;
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every capture of `wanted` in these sources, with the first place it appears. */
export function collect(sources: Source[], wanted: RegExp): Map<string, string> {
  const found = new Map<string, string>();
  for (const source of sources) {
    source.lines.forEach((line, i) => {
      for (const match of line.matchAll(wanted)) {
        const name = match.slice(1).find(Boolean);
        if (name && !found.has(name)) found.set(name, `${source.file}:${i + 1}`);
      }
    });
  }
  return found;
}

export interface Match {
  rust?: string;
  proof?: string;
}

/** `path#anchor` to `path:line`: the first line of that file holding the anchor, or null. */
export function resolveAnchor(spec: string, sources: Source[]): string | null {
  const cut = spec.indexOf("#");
  if (cut < 1 || cut === spec.length - 1) return null;
  const file = spec.slice(0, cut);
  const anchor = spec.slice(cut + 1);
  for (const source of sources) {
    if (source.file !== file) continue;
    const at = source.lines.findIndex((line) => line.includes(anchor));
    if (at >= 0) return `${file}:${at + 1}`;
  }
  return null;
}

/**
 * Lay the hand-read pairs over the rows. A Rust anchor is looked up in code that
 * is not a test and a proof anchor in tests only; a pair naming no row, or an
 * anchor no longer there, is a problem and not a silent hole.
 */
export function applyMatches(sections: Array<{ title: string; rows: Row[] }>, matches: Record<string, Match>, rust: Source[], tests: Source[]): string[] {
  const rows = new Map<string, Row>();
  for (const { title, rows: all } of sections) for (const row of all) rows.set(`${title}: ${row.item}`, row);
  const problems: string[] = [];
  for (const [key, match] of Object.entries(matches)) {
    const row = rows.get(key);
    if (!row) {
      problems.push(`no row "${key}"`);
      continue;
    }
    for (const [column, sources] of [["rust", rust], ["proof", tests]] as const) {
      const spec = match[column];
      if (!spec) continue;
      const found = resolveAnchor(spec, sources);
      if (found) row[column] = found;
      else problems.push(`"${key}": ${column} anchor not found: ${spec}`);
    }
  }
  return problems;
}

function main(): void {
  const root = resolve(import.meta.dir, "../..");
  const dir = join(root, "openspec/changes/server-on-rust");
  const listed = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter(Boolean);
  const read = (file: string): Source => ({ file, lines: readFileSync(join(root, file), "utf8").split(/\r?\n/) });

  const bun = listed
    .filter((f) => (f === "server.ts" || f.startsWith("server/")) && /\.(ts|mjs)$/.test(f))
    .filter((f) => !/(\.test\.|\.fixture\.|\.testkit\.|-harness\.|test-support\.|migrations-embedded)/.test(f))
    .map(read);
  // The code of a Rust file ends where its test module starts.
  const rust: Source[] = [];
  const tests: Source[] = [];
  for (const file of listed.filter((f) => /^(native|server-rs)\/.*\.(rs|json)$/.test(f) && !/(\/parity\/|\/tests\/|\/bin\/|fake\.rs$|golden|fixtures)/.test(f))) {
    const source = read(file);
    if (/(_tests?|tests)\.rs$/.test(file)) {
      tests.push(source);
      continue;
    }
    const cut = testModuleStart(source.lines);
    rust.push({ file, lines: cut < 0 ? source.lines : source.lines.slice(0, cut) });
    if (cut >= 0) tests.push({ file, lines: source.lines.map((line, i) => (i < cut ? "" : line)) });
  }
  const testPaths = /^(tests\/contract\/|server-rs\/tests\/|native\/[^/]+\/(tests|parity)\/|native\/[^/]+\/[^/]*parity[^/]*\.test\.)/;
  // A JSON file is a proof only when it holds recorded cases, not any corpus of words.
  const proves = (file: string) => /\.(ts|rs)$/.test(file) || /^tests\/contract\/.*\.json$|cases[^/]*\.json$/.test(file);
  for (const file of listed) if (testPaths.test(file) && proves(file)) tests.push(read(file));

  const claims = execFileSync("bun", ["run", "scripts/check-route-shadowing.ts", "--all"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .split(/\r?\n/).flatMap((line) => readClaim(line) ?? []);
  if (claims.length < 400) throw new Error(`only ${claims.length} route claims read: the output of check-route-shadowing changed`);

  const sections: Array<{ title: string; rows: Row[] }> = [];
  const section = (title: string, rows: Row[]) => sections.push({ title, rows: rows.sort((a, b) => a.item.localeCompare(b.item)) });

  const routes = new Map<string, Claim>();
  for (const claim of claims) routes.set(`${claim.methods?.join("|") ?? "ANY"} ${claim.value}`, claim);
  const declared = registrations(rust.filter((s) => !s.file.startsWith("native/gate/")));
  const branches = arms(rust);
  const crateOf = (file: string) => file.split("/").slice(0, 2).join("/");
  const spelledBy = new Map<string, boolean>();
  const crateSpells = (file: string, literal: string) => {
    const key = `${crateOf(file)} ${literal}`;
    if (!spelledBy.has(key)) spelledBy.set(key, declared.some((r) => crateOf(r.at) === crateOf(file) && r.template.split("/").includes(literal)) ||
      rust.some((s) => crateOf(s.file) === crateOf(file) && s.lines.some((line) => line.includes(`/api/${literal}`))));
    return spelledBy.get(key)!;
  };
  section("routes", [...routes].map(([item, claim]) => {
    const handler = handlerOf(claim, declared) ?? armOf(claim, branches, crateSpells);
    const parts = literalsOf(claim);
    const home = handler ? undefined : rust.find((s) => parts.every((part) => s.lines.some((line) => line.includes(part))));
    const words = home && parts.length ? firstLine([home], new RegExp(escaped(parts.at(-1)!))) : null;
    return { item, bun: claim.at.replace(/\\/g, "/"), rust: handler ?? (words && `words only: ${words}`), proof: routeProof(claim, tests) };
  }));

  const named = (title: string, items: Map<string, string>, wanted: (name: string) => RegExp) =>
    section(title, [...items].map(([item, at]) => ({ item, bun: at, rust: firstLine(rust, wanted(item)), proof: firstLine(tests, wanted(item)) })));
  const word = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${escaped(name)}(?![A-Za-z0-9_])`);

  const surface = "server/mcp/tool-surface.golden.json";
  const tools = new Map<string, string>();
  const surfaceText = readFileSync(join(root, surface), "utf8");
  // Any depth: the golden groups the names by profile.
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      if (/^[a-z]+(_[a-z0-9]+)+$/.test(value)) tools.set(value, surface);
    } else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(JSON.parse(surfaceText));
  named("agent tools", tools, word);
  named("events", collect(bun, /\btype:\s*["']([a-z][\w-]*(?::[\w-]+)+)["']/g), (name) => new RegExp(`["\\\\]${escaped(name)}["\\\\]`));
  named("written tables", collect(bun, /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z]+_[a-z0-9_]+|topics|messages|tasks|devices|users)\b/g),
    (name) => new RegExp(`\\b(INTO|UPDATE|FROM)\\s+${escaped(name)}\\b`, "i"));
  named("environment variables", collect(bun, /\benv(?:\.|\[["'])([A-Z][A-Z0-9_]{2,})/g), word);

  const columns = listed.filter((f) => f.startsWith("server/db/migrations/") && /settings/.test(f)).map(read);
  named("settings columns", collect(columns, /\bADD\s+COLUMN\s+([a-z_][a-z0-9_]*)/gi), word);

  const counterpart = (file: string) => firstLine(rust, new RegExp(`(?<![A-Za-z0-9_-])${escaped(basename(file))}(?![A-Za-z0-9_])`));
  const periodic = collect(bun, /\b((?:setInterval|Bun\.cron)\s*\(.*)$/g);
  section("periodic work", [...periodic].map(([, at]) => ({ item: at, bun: at, rust: counterpart(at.split(":")[0]!), proof: null })));
  const boot = bun.filter((s) => s.file === "server.ts" || s.file.startsWith("server/boot/"));
  named("startup", startupCalls(boot), (name) => word(snakeCase(name)));

  // A file is ported when a Rust source names it or the ownership list holds it.
  const owned = new Map<string, string>();
  const ownership = JSON.parse(readFileSync(join(dir, "ownership.json"), "utf8")) as Record<string, { crate: string; files?: string[] }>;
  for (const entry of Object.values(ownership)) for (const file of entry.files ?? []) owned.set(file, entry.crate);
  section("source files", bun.map(({ file }) => {
    const tail = file.split("/").slice(-2).join("/");
    const byPath = firstLine(rust, new RegExp(`(?<![A-Za-z0-9_-])${escaped(tail)}(?![A-Za-z0-9_])`)) ?? counterpart(file);
    return { item: file, bun: file, rust: byPath ?? owned.get(file) ?? null, proof: null };
  }));

  const matchDir = join(dir, "inventory-matches");
  const matches: Record<string, Match> = {};
  for (const name of existsSync(matchDir) ? readdirSync(matchDir).filter((n) => n.endsWith(".json")).sort() : []) {
    for (const [key, match] of Object.entries(JSON.parse(readFileSync(join(matchDir, name), "utf8")) as Record<string, Match>)) {
      if (matches[key]) throw new Error(`"${key}" is matched twice`);
      matches[key] = match;
    }
  }
  // Untracked files count: a test written together with its match is not in `git ls-files` yet.
  const known = new Set([...rust, ...tests].map((s) => s.file));
  const anchored = [...new Set(Object.values(matches).flatMap((m) => [m.rust, m.proof]).flatMap((spec) => (spec ? [spec.split("#")[0]!] : [])))];
  for (const file of anchored.filter((f) => !known.has(f) && /^(native|server-rs|tests|scripts|desktop-tauri|cli|shared|client)\//.test(f) && existsSync(join(root, f)))) {
    if (/\.(test|spec)\.tsx?$|_tests?\.rs$|(^|\/)tests(\.rs$|\/)/.test(file)) tests.push(read(file));
    else rust.push(read(file));
  }
  const problems = applyMatches(sections, matches, rust, tests);
  if (problems.length) throw new Error(`inventory-matches out of date:\n${problems.join("\n")}`);

  const waiversFile = join(dir, "inventory-waivers.json");
  const waivers: Record<string, string> = existsSync(waiversFile) ? JSON.parse(readFileSync(waiversFile, "utf8")) : {};
  const items = new Set(sections.flatMap(({ title, rows }) => rows.map((r) => `${title}: ${r.item}`)));
  const stale = Object.keys(waivers).filter((key) => !items.has(key));
  if (stale.length) throw new Error(`inventory-waivers name no row:\n${stale.join("\n")}`);
  // A source file has no behaviour of its own to test: its rows stop at the Rust line.
  const needsProof = new Set(["routes", "agent tools", "events", "written tables", "environment variables", "settings columns", "periodic work", "startup"]);
  const cell = (value: string | null) => value ?? "**missing**";
  const counts: string[] = [];
  const bodies: string[] = [];
  let open = 0;
  for (const { title, rows } of sections) {
    const reasonOf = (row: Row) => waivers[`${title}: ${row.item}`];
    const left = rows.filter((r) => !reasonOf(r));
    const noRust = left.filter((r) => !r.rust || r.rust.startsWith("words only:")).length;
    const noProof = needsProof.has(title) ? left.filter((r) => r.rust && !r.rust.startsWith("words only:") && !r.proof).length : 0;
    open += noRust + noProof;
    counts.push(`| ${title} | ${rows.length} | ${rows.length - left.length} | ${noRust} | ${needsProof.has(title) ? noProof : "n/a"} |`);
    bodies.push(`\n## ${title}\n\n| item | Bun | Rust | proof |\n|---|---|---|---|\n` + rows.map((r) => {
      const item = r.item.replace(/\|/g, "\\|");
      if (reasonOf(r)) return `| ${item} | ${r.bun} | not needed: ${reasonOf(r)} | |`;
      return `| ${item} | ${r.bun} | ${cell(r.rust)} | ${needsProof.has(title) ? cell(r.proof) : ""} |`;
    }).join("\n"));
  }
  const report = [
    "# What the Bun server does, and where it is in Rust",
    "",
    "Generated by `bun run scripts/rust-port/inventory.ts`: regenerate, never edit. A row is open while it is",
    "missing its Rust line or, in every section but the source files, the test that exercises it. A route",
    "counts only with the line that declares it: `words only` is a lead to read by hand, not a handler, and it",
    "does not say the route is missing (Rust also dispatches sub-paths in ways the command does not read). A periodic",
    "job has no name a test can ask for, so its row stays open until a reason or a proof is written for it.",
    "",
    "| section | rows | not needed | not found in Rust | without a proof |",
    "|---|---|---|---|---|",
    ...counts,
    ...bodies,
    "",
  ].join("\n");
  const check = process.argv.includes("--check");
  if (!check) writeFileSync(join(dir, "inventory.md"), report);
  console.log(["section | rows | not needed | not found in Rust | without a proof", ...counts, `open rows: ${open}`].join("\n"));
  if (check && open) process.exit(1);
}

if (import.meta.main) main();
