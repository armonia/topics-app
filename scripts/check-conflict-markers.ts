#!/usr/bin/env bun
/**
 * No tracked file keeps the markers of an unresolved merge: a comment holding
 * them parses, typechecks and passes its tests. Markdown is left out, where a
 * line may quote them.
 *
 * Usage: `bun run scripts/check-conflict-markers.ts`, exits 1 listing the lines.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

/** `path:line:text` of every tracked text line that opens or closes a conflict. */
export function conflictMarkers(repoRoot: string): string[] {
  const got = spawnSync("git", ["grep", "-nIE", "^(<{7}|>{7}) ", "--", ".", ":(exclude,icase)*.md"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  // `git grep` exits 1 on no match: anything above is a search that did not happen.
  if (got.status !== 0 && got.status !== 1) throw new Error(`git grep failed: ${got.stderr || got.error}`);
  return got.stdout.split("\n").filter(Boolean);
}

if (import.meta.main) {
  const hits = conflictMarkers(resolve(import.meta.dir, ".."));
  if (hits.length) {
    console.error(`Conflict markers in tracked files:\n${hits.join("\n")}`);
    process.exit(1);
  }
  console.log("No conflict markers in tracked files.");
}
