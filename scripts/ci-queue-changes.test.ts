/**
 * The declaration of an intentional queue change (GATE-37): declared drift passes, undeclared drift stays red, and a
 * line already on main declares nothing for the next change to the same step.
 *
 * @covers GATE-37
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredByThisChange, declaredQueueChanges, QUEUE_CHANGES_DIR, queueBase, showAt, undeclaredDrift } from "./ci-queue-changes.ts";

const DRIFT = ["merge_group: e2e matrix differs", "push: e2e matrix differs"];
const LINES = "# comment\n\nmerge_group: e2e matrix differs\n  push: e2e matrix differs  \n";

describe("declared queue changes", () => {
  it("an undeclared drift stays red", () => {
    expect(undeclaredDrift(DRIFT, "")).toEqual(DRIFT);
    expect(undeclaredDrift(DRIFT, "# merge_group: e2e matrix differs\nmerge_group: e2e")).toEqual(DRIFT);
  });

  it("a declared drift passes, line by line", () => {
    expect(undeclaredDrift(DRIFT, LINES)).toEqual([]);
    expect(undeclaredDrift(DRIFT, "push: e2e matrix differs")).toEqual(["merge_group: e2e matrix differs"]);
  });

  it("a line already on main declares nothing", () => {
    expect(undeclaredDrift(DRIFT, declaredByThisChange(LINES, LINES))).toEqual(DRIFT);
    expect(undeclaredDrift(DRIFT, declaredByThisChange(LINES, "merge_group: e2e matrix differs"))).toEqual(["merge_group: e2e matrix differs"]);
    expect(undeclaredDrift(DRIFT, declaredByThisChange(LINES, ""))).toEqual([]);
  });
});

// A throwaway repo: main moves the queue after the branch is cut (a), or the branch moves it itself (b).
describe("the base of the comparison is where the branch left origin/main", () => {
  const CI = ".github/workflows/ci.yml";
  const MAIN_FILE = `${QUEUE_CHANGES_DIR}/main.txt`;
  const CARD_FILE = `${QUEUE_CHANGES_DIR}/card.txt`;
  const repo = () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-queue-base-"));
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    };
    const commit = (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
      git("add", "-A");
      git("commit", "-qm", "c");
    };
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    mkdirSync(join(dir, QUEUE_CHANGES_DIR), { recursive: true });
    git("init", "-q", "-b", "main");
    return { dir, git, commit };
  };

  it("a branch behind main that does not touch the queue reads its own base; one that changes it differs from it", () => {
    const { dir, git, commit } = repo();
    try {
      commit({ [CI]: "queue: old\n" });
      git("branch", "card");
      commit({ [CI]: "queue: moved by main\n", [MAIN_FILE]: "main declares this\n" });
      git("update-ref", "refs/remotes/origin/main", "main");
      git("checkout", "-q", "card");
      mkdirSync(join(dir, QUEUE_CHANGES_DIR), { recursive: true });
      expect(showAt("origin/main", CI, dir)).toBe("queue: moved by main\n");
      expect(showAt(queueBase(dir), CI, dir)).toBe("queue: old\n");
      expect(declaredQueueChanges(dir)).toBe("");
      commit({ [CI]: "queue: moved by the branch\n", [CARD_FILE]: "the branch declares this\n" });
      expect(showAt(queueBase(dir), CI, dir)).toBe("queue: old\n");
      expect(declaredQueueChanges(dir)).toBe("the branch declares this");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a file already on main declares nothing, the same line in a new file declares again", () => {
    const { dir, git, commit } = repo();
    try {
      commit({ [CI]: "queue\n", [MAIN_FILE]: "push: e2e matrix differs\n" });
      git("update-ref", "refs/remotes/origin/main", "main");
      git("checkout", "-qb", "card");
      expect(declaredQueueChanges(dir)).toBe("");
      commit({ [CARD_FILE]: "push: e2e matrix differs\n", [`${QUEUE_CHANGES_DIR}/README.md`]: "merge_group: prose is not a declaration\n" });
      expect(declaredQueueChanges(dir)).toBe("push: e2e matrix differs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without a merge base (no origin/main, or a depth-1 checkout) the tip is the strict fallback", () => {
    const { dir, commit } = repo();
    try {
      commit({ [CI]: "queue\n" });
      expect(queueBase(dir)).toBe("origin/main");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
