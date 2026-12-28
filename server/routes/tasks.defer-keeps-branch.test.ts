/**
 * A wait declared over the route keeps the branch the card's worktree carries.
 *
 * The branch is asked of a real git, off the event loop, before the wait frees the topic.
 *
 * @covers LOOP-SPAWN-01
 * @covers KANBAN-07
 */
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { createTasksRouter } from "./tasks";
import { call, freshDb, makeCtx } from "./tasks-test-support";

const root = mkdtempSync(join(tmpdir(), "defer-branch-"));
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a wait declared over the route keeps the branch the card's worktree carries", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { stdio: "ignore", env: gitEnv() });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "-b", "topics/own-work");
  git("commit", "-q", "--allow-empty", "-m", "work");
  const db = freshDb();
  const router = createTasksRouter(makeCtx(db, []), undefined, { repoRootFor: () => root });
  db.run("INSERT INTO topics (id) VALUES ('top-wait')");
  const card = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();
  db.prepare("UPDATE tasks SET assigned_topic_id = 'top-wait', status = 'in_progress' WHERE id = ?").run(card.id);

  const answer = (await call(router, "POST", `/api/sessions/s1/tasks/${card.id}/defer`, { reason: "the CI is running", minutes: 15 }))!;

  expect(answer.status).toBe(200);
  expect(db.prepare("SELECT prior_branch, assigned_topic_id FROM tasks WHERE id = ?").get(card.id)).toEqual({ prior_branch: "topics/own-work", assigned_topic_id: null });
});
