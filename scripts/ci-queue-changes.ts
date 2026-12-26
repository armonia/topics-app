/**
 * A change to what the merge queue or a push to main runs is allowed only when the pull request declares it, line by
 * line, in a `.txt` file of its own under QUEUE_CHANGES_DIR (GATE-37): the declaration sits in the diff, so the review
 * sees that the gate changes on purpose. Without it, a PR that only meant to speed up pull requests could quietly weaken
 * the queue. Only the lines the change adds against its base count: a line left by an older PR covers a whole step, so
 * it declares nothing. ONE FILE PER CHANGE, because a single list that every CI PR appended to was a conflict on GitHub
 * (which ignores `merge=union`) for every pair of them.
 * Read by scripts/ci-pr-jobs.test.ts, which computes the drift. A step whose env changes (e.g. a new cap) counts as changed.
 *
 * THE BASE IS WHERE THE CHANGE LEFT origin/main, NOT origin/main ITSELF. Against the tip, a branch that never touched
 * ci.yml went red as soon as main changed the queue after it was cut: the "drift" was main's own change, read
 * backwards (19/12/2026, nine PRs of one batch, run 50428974605: the merge ref was built on 8a6ae3c, main had moved
 * to 8ff54ab). Only the change's own diff is judged here; the queue judges the merged tree, and there HEAD descends
 * from main, so the merge base is origin/main and nothing loosens.
 */
import { readdirSync, readFileSync } from "node:fs";

// The declarations live in this folder; a step added to a job that also runs on the queue is listed there.
export const QUEUE_CHANGES_DIR = ".github/ci-queue-changes";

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

const gitShowEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0" });

/**
 * The commit this checkout is judged against: `git merge-base HEAD origin/main`. Without the history (the depth-1
 * checkouts of the queue and of push) there is no merge base, and the tip is the strict fallback.
 */
export function queueBase(root = new URL("..", import.meta.url).pathname): string {
  const r = Bun.spawnSync(["git", "merge-base", "HEAD", "origin/main"], { cwd: root, env: gitShowEnv() });
  const sha = r.exitCode === 0 ? r.stdout.toString().trim() : "";
  return sha || "origin/main";
}

/** `path` at `rev`, or null when git cannot show it. */
export function showAt(rev: string, path: string, root = new URL("..", import.meta.url).pathname): string | null {
  const r = Bun.spawnSync(["git", "show", `${rev}:${path}`], { cwd: root, env: gitShowEnv() });
  return r.exitCode === 0 ? r.stdout.toString() : null;
}

/** What this checkout declares beyond its base, file by file; a file the base does not have counts whole. */
export function declaredQueueChanges(root = new URL("..", import.meta.url).pathname, base = queueBase(root)): string {
  let names: string[] = [];
  try {
    names = readdirSync(`${root}/${QUEUE_CHANGES_DIR}`).filter((n) => n.endsWith(".txt")).sort();
  } catch {
    return "";
  }
  return names
    .map((name) => {
      const path = `${QUEUE_CHANGES_DIR}/${name}`;
      return declaredByThisChange(readFileSync(`${root}/${path}`, "utf8"), showAt(base, path, root) ?? "");
    })
    .join("\n")
    .trim();
}
