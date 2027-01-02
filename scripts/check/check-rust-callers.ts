/**
 * A RUST FUNCTION NO PROGRAM REACHES, OR A QUESTION NOBODY ANSWERS, TURNS THE BUILD RED.
 *
 *   bun run check:rust-callers            the verdict
 *   bun run check:rust-callers --list     every dark function, a chain's start marked `*`, then the empty hooks, marked `?`
 *   bun run check:rust-callers --write    drops from the list what is reached or gone
 *
 * Three pieces of the server were translated, tested and wired by nobody, and people were
 * without them for days (`rust-callers.ts`). What was dark when the check was born is in
 * `rust-callers.allowed.json`, each group with why. A new dark function is wired, or removed, or
 * written there with its reason; one that gets a caller leaves the list, so it only shrinks.
 *
 * The other half is the empty hook: code that is reached asks a trait, and the product can only
 * hear "no" or "nothing", because the answer was never wired. A card already in main started again
 * with an agent for that. `rust-hooks.allowed.json` holds the known ones, by the same rule.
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
  const { all, dark, heads, unwired } = scanRepo(root);
  if (process.argv.includes("--list")) {
    for (const fn of dark.filter(judged)) console.log(`${heads.has(fn) ? "*" : " "} ${fn.id}  ${fn.file}:${fn.line}`);
    for (const fn of unwired) console.log(`? ${fn.id}  ${fn.file}:${fn.line}`);
    process.exit(0);
  }
  // Not one function found, or everything dark, is a scan that broke, not a clean repo.
  if (all.length < 10_000 || dark.length > all.length / 5) {
    console.error(`check-rust-callers: ${all.length} functions read and ${dark.length} unreached: the scan no longer understands the sources`);
    process.exit(2);
  }
  const write = process.argv.includes("--write");
  const lists = [
    { name: "rust-callers.allowed.json", found: dark, what: "no program reaches it", ask: "function(s) complete and called by nobody: wire them, remove them" },
    { name: "rust-hooks.allowed.json", found: unwired, what: "asked, and the product always answers no or nothing", ask: "empty hook(s): answer them where the product implements the trait, remove the question" },
  ];
  let red = false;
  for (const { name, found, what, ask } of lists) {
    const file = join(import.meta.dir, name);
    const groups = JSON.parse(readFileSync(file, "utf8")) as Group[];
    const { fresh, stale, noReason } = verdict(found, groups);
    if (write) {
      const gone = new Set(stale);
      const kept = groups.map((g) => ({ ...g, functions: g.functions.filter((f) => !gone.has(f)) })).filter((g) => g.functions.length > 0);
      writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`);
      console.log(`check-rust-callers: ${gone.size} entries dropped from ${name}`);
    }
    for (const fn of fresh) console.error(`${fn.file}:${fn.line}  ${fn.id}: ${what}`);
    if (fresh.length > 0) console.error(`\n${fresh.length} ${ask}, or give the reason in scripts/check/${name}`);
    if (stale.length > 0 && !write) console.error(`${stale.length} entries of ${name} are reached now, or gone: bun run check:rust-callers --write\n  ${stale.slice(0, 10).join("\n  ")}`);
    for (const reason of noReason) console.error(`a group of ${name} says too little of why: «${reason}»`);
    red ||= fresh.length > 0 || noReason.length > 0 || (stale.length > 0 && !write);
  }
  if (!red) console.log(`check-rust-callers: ${all.length} functions, ${dark.filter(judged).length} known without a caller and ${unwired.length} empty hooks, none new`);
  process.exit(red ? 1 : 0);
}
