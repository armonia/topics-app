#!/usr/bin/env bun
/**
 * scripts/check-safe-area-source.ts: fail when the safe area is read straight
 * from `env(safe-area-inset-*)` anywhere but the one file that defines the
 * `--sat/--sab/--sal/--sar` variables.
 *
 * Why: the e2e suite simulates a notch by overriding `--sat`/`--sab` on
 * `<html>`. A surface that reads `env()` directly ignores that override, so at
 * a simulated 402x874 (62/34) it renders flush to y=0 while the test passes:
 * the test is blind. On a real phone both paths give the same number, which
 * is exactly why the drift stays invisible until an audit screenshot.
 *
 * Comments are scanned too on purpose: a comment that names the raw `env()`
 * invites the next copy-paste. Write "the top inset (`--sat`)" instead.
 *
 * Run: `bun run check:safe-area-source`
 *      `bun run scripts/check-safe-area-source.ts file …` (scan those instead)
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");
/** The only file allowed to call `env(safe-area-inset-*)`: it defines the variables. */
export const SOURCE_FILE = "client/src/index.css";
const SCAN_ROOTS = ["client/src"];
const EXTENSIONS = /\.(css|tsx?|jsx?|html)$/;
const SKIP_DIRS = new Set(["node_modules", "dist", "build"]);
const PATTERN = /env\(\s*safe-area-inset-/;

export interface Hit { file: string; line: number; text: string }

export function scanText(file: string, text: string): Hit[] {
  if (file === SOURCE_FILE) return [];
  const hits: Hit[] = [];
  text.split("\n").forEach((l, i) => {
    if (PATTERN.test(l)) hits.push({ file, line: i + 1, text: l.trim() });
  });
  return hits;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXTENSIONS.test(name)) out.push(p);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const files: string[] = [];
  if (args.length) files.push(...args.map((a) => resolve(a)));
  else for (const r of SCAN_ROOTS) walk(join(ROOT, r), files);
  const hits = files.flatMap((f) => scanText(relative(ROOT, f), readFileSync(f, "utf8")));
  if (hits.length) {
    console.error(`check:safe-area-source: ${hits.length} direct env(safe-area-inset-*) outside ${SOURCE_FILE}.`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.text.slice(0, 160)}`);
    console.error("Read var(--sat|--sab|--sal|--sar) instead, so the e2e override reaches this surface.");
    process.exit(1);
  }
  console.log(`check:safe-area-source: ok (${files.length} files, only ${SOURCE_FILE} reads env()).`);
}
