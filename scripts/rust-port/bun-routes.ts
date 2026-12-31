#!/usr/bin/env bun
/**
 * The routes Bun serves, for the server without Bun: a request nobody answers is
 * a route left behind only when Bun would have answered it. Everything else is an
 * address somebody made up, and the sentinel must not count it.
 *
 *   bun run scripts/rust-port/bun-routes.ts           # writes server-rs/src/bun-routes.txt
 *   bun run scripts/rust-port/bun-routes.ts --check   # exit 1 when that file is not what the code says
 *
 * Read from every source of the server (`bun-route-reader.ts`), never written by
 * hand. A route missing here is a hole nobody hears about, one too many is at worst
 * a false alarm: what cannot be read in full keeps its whole prefix and any method,
 * and an address that cannot be read at all stops the generation.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRoutes, type Route } from "./bun-route-reader";

const ROOT = resolve(import.meta.dir, "../..");
export const BUN_ROUTES = join(ROOT, "server-rs/src/bun-routes.txt");
/** Fewer than this means the reader broke, not that Bun lost its routes. */
const AT_LEAST = 400;

/** Sources that compare addresses and answer none under `/api/`. A new one not listed here is read: too much, never too little. */
export const NO_ROUTES = {
  "who may call, asked before the routers": [
    "server/lib/device-auth.ts", "server/lib/grants.ts", "scripts/lib/db/node-scope.ts", "server/lib/primary-fence.ts",
    "server/lib/screen-scope.ts", "server/routes/access-gate.ts", "server/routes/terminal-bridge-roster.ts",
  ],
  "rewrites or records the address of a request": ["server/lib/board-alias.ts", "server/usage/card-actions.ts"],
  "pages, files and sockets": ["server/browser-local-file-url.ts", "server/routes/static-files.ts"],
};

/** `METHODS KIND VALUE` lines, sorted, one per address: no file and no line number, so the list moves only with the routes. */
export function linesOf(routes: Route[]): string[] {
  const found = new Map<string, Set<string>>();
  for (const { kind, value, methods } of routes) {
    const key = `${kind} ${value}`;
    const all = found.get(key) ?? new Set();
    for (const m of methods ?? ["ANY"]) all.add(m);
    found.set(key, all);
  }
  return [...found].map(([key, methods]) => `${methods.has("ANY") ? "ANY" : [...methods].sort().join("|")} ${key}`).sort();
}

/** The calls between the processes, which no router of the table answers. */
export function internalRoutesOf(sources: string[]): string[] {
  const paths = sources.flatMap((text) => [...text.matchAll(/"(\/__(?:front|daemon)\/[\w-]+)"/g)].map((m) => m[1]!));
  return [...new Set(paths)].sort().map((path) => `ANY exact ${path}`);
}

export function bunRoutes(): string {
  const skipped = new Set(Object.values(NO_ROUTES).flat());
  const sources = execFileSync("git", ["ls-files", "server.ts", "server/*.ts"], { cwd: ROOT, encoding: "utf8" })
    .split("\n").filter((f) => f && !/\.test\.|test-support|\.fixture\./.test(f))
    .map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
  const routes: Route[] = [];
  const unread: string[] = [];
  for (const { file, text } of sources) {
    if (skipped.has(file) || !/pathname|matchRoute/.test(text)) continue;
    const read = readRoutes(text, join(ROOT, file));
    routes.push(...read.routes);
    // Elsewhere an address nobody can read is the one of an outside service.
    if (file.startsWith("server/routes/") || read.routes.length) unread.push(...read.unread.map((u) => `${file}:${u}`));
  }
  if (unread.length) throw new Error(`addresses nobody can read, so routes that may be missing:\n${unread.join("\n")}`);
  const lines = linesOf(routes);
  if (lines.length < AT_LEAST) throw new Error(`only ${lines.length} routes read: the reader no longer understands the routers`);
  return `${["# Written by scripts/rust-port/bun-routes.ts: do not edit.", ...lines, ...internalRoutesOf(sources.map((s) => s.text))].join("\n")}\n`;
}

if (import.meta.main) {
  const now = bunRoutes();
  if (!process.argv.includes("--check")) writeFileSync(BUN_ROUTES, now);
  else if (readFileSync(BUN_ROUTES, "utf8") !== now) {
    console.error("server-rs/src/bun-routes.txt is not what the routers say: bun run scripts/rust-port/bun-routes.ts");
    process.exit(1);
  }
}
