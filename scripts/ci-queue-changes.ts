/**
 * A change to what the merge queue or a push to main runs is allowed only when the pull request declares it, line by
 * line, in QUEUE_CHANGES_FILE (GATE-37): the declaration sits in the diff, so the review sees that the gate changes on
 * purpose. Without it, a PR that only meant to speed up pull requests could quietly weaken the queue. Only the lines
 * the change adds against origin/main count: a line left by an older PR covers a whole step, so it declares nothing.
 * Read by scripts/ci-pr-jobs.test.ts, which computes the drift.
 */
import { readFileSync } from "node:fs";

export const QUEUE_CHANGES_FILE = ".github/ci-queue-changes.txt";

/** The lines of `mineText` that `mainText` does not have, trimmed. */
export function declaredByThisChange(mineText: string, mainText: string): string {
  const onMain = new Set(mainText.split("\n").map((l) => l.trim()));
  return mineText.split("\n").filter((l) => !onMain.has(l.trim())).join("\n");
}

/** The drift lines no declaration covers; blank lines and `#` comments declare nothing. */
export function undeclaredDrift(drift: string[], declaredText: string): string[] {
  const declared = new Set(declaredText.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
  return drift.filter((d) => !declared.has(d));
}

/** What this checkout declares beyond origin/main; origin/main unreadable (shallow clone) counts as an empty file. */
export function declaredQueueChanges(root = new URL("..", import.meta.url).pathname): string {
  let mine = "";
  try {
    mine = readFileSync(`${root}/${QUEUE_CHANGES_FILE}`, "utf8");
  } catch {
    return "";
  }
  const main = Bun.spawnSync(["git", "show", `origin/main:${QUEUE_CHANGES_FILE}`], { cwd: root, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return declaredByThisChange(mine, main.exitCode === 0 ? main.stdout.toString() : "");
}
