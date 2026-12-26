/**
 * A card whose work lives in the folder named by a `dir:` line of its
 * description: a repository that is no project and has no registered worktree.
 * The delivery verifier searches it too, and the reviewers are told about it
 * when the delivered branch brings no diff.
 *
 * @covers KANBAN-11
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createTaskService, type TaskService } from "./tasks";
import { deliveryNotesInFlight } from "./tasks/shared";
import { freshDb, PID } from "./tasks-test-db";
import { reviewDelivery, type ReviewerDoors } from "./reconciler-topics-reviewer";
import { buildSensePrompt } from "./scheduled-review-sense";
import { gitEnv } from "../../tests/setup/bun-test-preload";

let base: string;
/** The repository of the board: the delivered branch lives here. */
let board: string;
/** The repository of the `dir:` line, known to nobody. */
let outside: string;
let sha: string;

/** A CI runner has no git identity: the fixture brings its own. */
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

function repo(path: string, message: string): string {
  mkdirSync(path, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, env: gitEnv(IDENTITY), encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(path, "a.txt"), message);
  git("add", "a.txt");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "card-dir-"));
  board = join(base, "board");
  outside = join(base, "shopping-mcp");
  repo(board, "board");
  sha = repo(outside, "the delivery");
  mkdirSync(join(outside, "src"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("the delivery verifier searches the folder of the card's `dir:` line", () => {
  let db: Database;
  let s: TaskService;
  beforeEach(() => {
    db = freshDb();
    s = createTaskService(db, { repoRootFor: () => board, listRepoRoots: () => [board] });
  });

  async function notes(description: string, summary: string): Promise<string> {
    const t = s.create({ projectId: PID, text: "Una card", description, status: "in_progress" });
    s.update({ taskId: t.id, actor: "agent", by: "agent-1", patch: { status: "review", summary } });
    await deliveryNotesInFlight();
    return s.get(t.id)!.comments.filter((c) => c.kind === "review-note").map((c) => c.content).join("\n");
  }

  test("a commit of that repository is not accused", async () => {
    expect(await notes(`Il lavoro.\ndir: ${outside}\n`, `Fatto, commit ${sha}.`)).toBe("");
  });

  test("a folder inside that repository, written in backticks, counts too", async () => {
    expect(await notes(`dir: \`${join(outside, "src")}\``, `Fatto, commit ${sha}.`)).toBe("");
  });

  test("a commit that exists nowhere is still reported", async () => {
    expect(await notes(`dir: ${outside}`, "Fatto, commit 0000000deadbee1.")).toContain("0000000deadbee1 non esiste");
  });
});

describe("the reviewers are told about that folder when the branch brings no diff", () => {
  async function reconcilerPrompt(diff: string, workDirs: string[]): Promise<string> {
    let seen = "";
    const doors: ReviewerDoors = {
      files: async () => [],
      diff: async () => diff,
      screens: async () => ({ state: "none" }) as unknown as Awaited<ReturnType<ReviewerDoors["screens"]>>,
      checkout: async () => ({ test: async () => null, read: () => null, write: () => {}, dispose: async () => {} }),
      ask: async (prompt) => { seen = prompt; return null; },
      nonce: () => "n1",
    };
    await reviewDelivery({ title: "t", description: "d", thread: "", personPaths: [], sightDelegated: false, workDirs }, doors);
    return seen;
  }
  const sensePrompt = (diff: string, workDirs: string[]) =>
    buildSensePrompt({ title: "t", description: "d", thread: "", humanAsk: "", diff, nonce: "n1", workDirs });

  test("an empty diff names the folder", async () => {
    expect(await reconcilerPrompt("", ["/code/shopping-mcp"])).toContain("/code/shopping-mcp");
    expect(sensePrompt("", ["/code/shopping-mcp"])).toContain("/code/shopping-mcp");
  });

  test("a diff with content, or no folder, says nothing of it", async () => {
    expect(await reconcilerPrompt("diff --git a/x b/x", ["/code/shopping-mcp"])).not.toContain("/code/shopping-mcp");
    expect(sensePrompt("diff --git a/x b/x", ["/code/shopping-mcp"])).not.toContain("/code/shopping-mcp");
    expect(await reconcilerPrompt("", [])).not.toContain("dir:");
    expect(sensePrompt("", [])).not.toContain("dir:");
  });
});
