#!/usr/bin/env bun
/**
 * The routes Bun serves, for the server without Bun: a request nobody answers is
 * a route left behind only when Bun would have answered it. Everything else is an
 * address somebody made up, and the sentinel must not count it.
 *
 *   bun run scripts/rust-port/bun-routes.ts           # writes server-rs/src/bun-routes.txt
 *   bun run scripts/rust-port/bun-routes.ts --check   # exit 1 when that file is not what the code says
 *
 * Read from the router sources (`check-route-shadowing.ts --all`) and from the
 * literals of the internal `/__` paths, never written by hand.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
export const BUN_ROUTES = join(ROOT, "server-rs/src/bun-routes.txt");
/** Fewer than this means the output of the reader changed, not that Bun lost its routes. */
const AT_LEAST = 400;

/** `METHODS KIND VALUE` lines, sorted: no file and no line number, so the list moves only with the routes. */
export function routesOf(claims: string): string[] {
  const found = new Set<string>();
  for (const line of claims.split("\n")) {
    const claim = /^claim\s+\w+ \S+:\d+ (\S+) (exact|pattern|prefix|regex) (.+)$/.exec(line);
    if (!claim) continue;
    const [, methods, kind, value] = claim as unknown as [string, string, string, string];
    // A whole namespace with any method is the guard in front of its routes, which are claims of their own.
    if (kind === "regex" && methods === "ANY" && /\|\$\)\/\w*$/.test(value)) continue;
    // The Rust side knows no regular expression literal: the bare pattern.
    const written = kind === "regex" ? value.slice(1, value.lastIndexOf("/")).replaceAll("\\/", "/") : value;
    found.add(`${methods} ${kind} ${written}`);
  }
  return [...found].sort();
}

/** The calls between the processes, which no router of the table claims. */
export function internalRoutesOf(sources: string[]): string[] {
  const paths = sources.flatMap((text) => [...text.matchAll(/"(\/__(?:front|daemon)\/[\w-]+)"/g)].map((m) => m[1]!));
  return [...new Set(paths)].sort().map((path) => `ANY exact ${path}`);
}

export function bunRoutes(): string {
  const claims = execFileSync("bun", ["run", "scripts/check-route-shadowing.ts", "--all"], { cwd: ROOT, encoding: "utf8" });
  const routes = routesOf(claims);
  if (routes.length < AT_LEAST) throw new Error(`only ${routes.length} routes read: the output of check-route-shadowing changed`);
  const files = execFileSync("git", ["ls-files", "server/*.ts"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => f && !f.includes(".test."));
  const internal = internalRoutesOf(files.map((f) => readFileSync(join(ROOT, f), "utf8")));
  return `${["# Written by scripts/rust-port/bun-routes.ts: do not edit.", ...routes, ...internal].join("\n")}\n`;
}

if (import.meta.main) {
  const now = bunRoutes();
  if (!process.argv.includes("--check")) writeFileSync(BUN_ROUTES, now);
  else if (readFileSync(BUN_ROUTES, "utf8") !== now) {
    console.error("server-rs/src/bun-routes.txt is not what the routers say: bun run scripts/rust-port/bun-routes.ts");
    process.exit(1);
  }
}
