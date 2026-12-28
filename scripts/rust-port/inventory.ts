#!/usr/bin/env bun
/**
 * What the Bun server does, item by item, and where each item is in Rust:
 * HTTP routes, agent tools, events, written tables, environment variables,
 * settings columns, periodic work and every source file. Each row carries the
 * Rust line that serves it and the test that exercises it, or a written reason
 * why it is not needed (`inventory-waivers.json`).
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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
    const cut = source.lines.findIndex((line) => line.startsWith("#[cfg(test)]"));
    rust.push({ file, lines: cut < 0 ? source.lines : source.lines.slice(0, cut) });
    if (cut >= 0) tests.push({ file, lines: source.lines.map((line, i) => (i < cut ? "" : line)) });
  }
  const testPaths = /^(tests\/contract\/|server-rs\/tests\/|native\/[^/]+\/(tests|parity)\/|native\/[^/]+\/[^/]*parity[^/]*\.test\.)/;
  for (const file of listed) if (testPaths.test(file) && /\.(ts|rs|json)$/.test(file)) tests.push(read(file));

  const claims = execFileSync("bun", ["run", "scripts/check-route-shadowing.ts", "--all"], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    .split(/\r?\n/).flatMap((line) => readClaim(line) ?? []);
  if (claims.length < 400) throw new Error(`only ${claims.length} route claims read: the output of check-route-shadowing changed`);

  const sections: Array<{ title: string; rows: Row[] }> = [];
  const section = (title: string, rows: Row[]) => sections.push({ title, rows: rows.sort((a, b) => a.item.localeCompare(b.item)) });

  const routes = new Map<string, Claim>();
  for (const claim of claims) routes.set(`${claim.methods?.join("|") ?? "ANY"} ${claim.value}`, claim);
  section("routes", [...routes].map(([item, claim]) => {
    const parts = literalsOf(claim);
    const home = rust.find((s) => parts.every((part) => s.lines.some((line) => line.includes(part))));
    const last = parts.at(-1);
    return {
      item,
      bun: claim.at.replace(/\\/g, "/"),
      rust: home && last ? firstLine([home], new RegExp(escaped(last))) : null,
      proof: routeProof(claim, tests),
    };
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

  // A file is ported when a Rust source names it or the ownership list holds it.
  const owned = new Map<string, string>();
  const ownership = JSON.parse(readFileSync(join(dir, "ownership.json"), "utf8")) as Record<string, { crate: string; files?: string[] }>;
  for (const entry of Object.values(ownership)) for (const file of entry.files ?? []) owned.set(file, entry.crate);
  section("source files", bun.map(({ file }) => {
    const tail = file.split("/").slice(-2).join("/");
    const byPath = firstLine(rust, new RegExp(`(?<![A-Za-z0-9_-])${escaped(tail)}(?![A-Za-z0-9_])`)) ?? counterpart(file);
    return { item: file, bun: file, rust: byPath ?? owned.get(file) ?? null, proof: null };
  }));

  const waiversFile = join(dir, "inventory-waivers.json");
  const waivers: Record<string, string> = existsSync(waiversFile) ? JSON.parse(readFileSync(waiversFile, "utf8")) : {};
  // Only these have a name a test can ask for: the other sections stop at the Rust line.
  const needsProof = new Set(["routes", "agent tools", "events", "written tables"]);
  const cell = (value: string | null) => value ?? "**missing**";
  const counts: string[] = [];
  const bodies: string[] = [];
  let open = 0;
  for (const { title, rows } of sections) {
    const reasonOf = (row: Row) => waivers[`${title}: ${row.item}`];
    const left = rows.filter((r) => !reasonOf(r));
    const noRust = left.filter((r) => !r.rust).length;
    const noProof = needsProof.has(title) ? left.filter((r) => r.rust && !r.proof).length : 0;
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
    "missing its Rust line or, for routes, tools, events and tables, the test that exercises it.",
    "",
    "| section | rows | not needed | missing in Rust | without a proof |",
    "|---|---|---|---|---|",
    ...counts,
    ...bodies,
    "",
  ].join("\n");
  const check = process.argv.includes("--check");
  if (!check) writeFileSync(join(dir, "inventory.md"), report);
  console.log(["section | rows | not needed | missing in Rust | without a proof", ...counts, `open rows: ${open}`].join("\n"));
  if (check && open) process.exit(1);
}

if (import.meta.main) main();
