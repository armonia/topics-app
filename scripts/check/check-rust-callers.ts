/**
 * A RUST FUNCTION NO PROGRAM REACHES TURNS THE BUILD RED.
 *
 *   bun run check:rust-callers            the verdict
 *   bun run check:rust-callers --list     every dark function, a chain's start marked `*`
 *   bun run check:rust-callers --write    drops from the list what is reached or gone
 *
 * Three pieces of the server were translated, tested and wired by nobody, and people were
 * without them for days (`rust-callers.ts`). What was dark when the check was born is in
 * `rust-callers.allowed.json`, each group with why. A new dark function is wired, or removed, or
 * written there with its reason; one that gets a caller leaves the list, so it only shrinks.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RustFn, scanRepo } from "./rust-callers";

export interface Group { reason: string; functions: string[] }

/** `crate::Type::name file`: the file tells apart two functions of one name. */
export const keyOf = (fn: RustFn) => `${fn.id} ${fn.file}`;

/** What the check judges: whatever another crate could call. An `impl` of a trait follows its trait. */
export const judged = (fn: RustFn) => fn.isPublic && (fn.viaTrait === null || fn.viaTrait === fn.owner);

export function verdict(dark: RustFn[], groups: Group[]) {
  const allowed = new Map<string, string>();
  const noReason: string[] = [];
  for (const group of groups) {
    if (group.reason.trim().length < 20) noReason.push(group.reason);
    for (const key of group.functions) allowed.set(key, group.reason);
  }
  const now = new Set(dark.filter(judged).map(keyOf));
  return {
    fresh: dark.filter((fn) => judged(fn) && !allowed.has(keyOf(fn))),
    stale: [...allowed.keys()].filter((key) => !now.has(key)),
    noReason,
  };
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..");
  const file = join(import.meta.dir, "rust-callers.allowed.json");
  const { all, dark, heads } = scanRepo(root);
  if (process.argv.includes("--list")) {
    for (const fn of dark.filter(judged)) console.log(`${heads.has(fn) ? "*" : " "} ${fn.id}  ${fn.file}:${fn.line}`);
    process.exit(0);
  }
  // Not one function found, or everything dark, is a scan that broke, not a clean repo.
  if (all.length < 10_000 || dark.length > all.length / 5) {
    console.error(`check-rust-callers: ${all.length} functions read and ${dark.length} unreached: the scan no longer understands the sources`);
    process.exit(2);
  }
  const groups = JSON.parse(readFileSync(file, "utf8")) as Group[];
  const { fresh, stale, noReason } = verdict(dark, groups);
  if (process.argv.includes("--write")) {
    const gone = new Set(stale);
    const kept = groups.map((g) => ({ ...g, functions: g.functions.filter((f) => !gone.has(f)) })).filter((g) => g.functions.length > 0);
    writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`);
    console.log(`check-rust-callers: ${gone.size} entries dropped`);
  }
  for (const fn of fresh) console.error(`${fn.file}:${fn.line}  ${fn.id}: no program reaches it`);
  if (fresh.length > 0) console.error(`\n${fresh.length} function(s) complete and called by nobody: wire them, remove them, or give the reason in scripts/check/rust-callers.allowed.json`);
  if (stale.length > 0 && !process.argv.includes("--write")) console.error(`${stale.length} entries of the list are reached now, or gone: bun run check:rust-callers --write\n  ${stale.slice(0, 10).join("\n  ")}`);
  for (const reason of noReason) console.error(`a group of the list says too little of why: «${reason}»`);
  const red = fresh.length > 0 || noReason.length > 0 || (stale.length > 0 && !process.argv.includes("--write"));
  if (!red) console.log(`check-rust-callers: ${all.length} functions, ${dark.filter(judged).length} known without a caller, none new`);
  process.exit(red ? 1 : 0);
}
