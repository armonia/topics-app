/**
 * @covers TOPIC-01
 * @covers WORKTREE-20
 *
 * DELETE /api/topics/:id — body validation for the archive/unarchive switch.
 *
 * Regression: `try { const body = await req.json(); if (typeof body.archived
 * === 'boolean') archive = body.archived; } catch {}` swallowed EVERY body
 * that was not `{ archived: <boolean> }` — including `{}`, `null`, `[]`,
 * `42`, `"x"`, and the `{"archive":false}` typo (archive vs archived) — and
 * fell through to the destructive default (`archive = true`), silently
 * archiving the topic with a 200 instead of refusing the request.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { setupTestDataDir, createTestAppContext, cleanupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createTopicsRouter } from "./topics";
import type { AppContext } from "../types";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { runSessionReapRound } from "../services/worktree-session-reap";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const ROOT = testTmpDir("topics-delete-archive-validation");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

async function makeTopic(ctx: AppContext, name: string): Promise<string> {
  const router = createTopicsRouter(ctx);
  const url = new URL("http://t.test/api/topics");
  const res = await router(new Request(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
  }), url, url.pathname, "POST");
  const body = await res!.json();
  return body.id;
}

async function deleteWithRawBody(ctx: AppContext, topicId: string, rawBody: string | undefined) {
  const router = createTopicsRouter(ctx);
  const url = new URL(`http://t.test/api/topics/${topicId}`);
  const res = await router(new Request(url, {
    method: "DELETE",
    ...(rawBody !== undefined ? { body: rawBody, headers: { "Content-Type": "application/json" } } : {}),
  }), url, url.pathname, "DELETE");
  return { status: res!.status, body: await res!.json() };
}

describe("DELETE /api/topics/:id — malformed or ambiguous bodies are refused", () => {
  const BAD_BODIES: Array<[string, string]> = [
    ["{}", "{}"],
    ["null", "null"],
    ["[]", "[]"],
    ["42", "42"],
    ['"x"', '"x"'],
    ['{"archive":false} (typo: archive, not archived)', '{"archive":false}'],
  ];

  for (const [label, raw] of BAD_BODIES) {
    test(`body ${label} is refused with 400 and does not archive the topic`, async () => {
      const ctx = await createTestAppContext();
      const id = await makeTopic(ctx, `bad-body-${label}`);
      const { status, body } = await deleteWithRawBody(ctx, id, raw);
      expect(status).toBe(400);
      expect(body.error).toBe("archived must be boolean");
      expect(ctx.getTopicById(id)?.archived).toBeFalsy();
    });
  }

  test("no body at all still archives (unchanged DELETE-without-body default)", async () => {
    const ctx = await createTestAppContext();
    const id = await makeTopic(ctx, "no-body");
    const { status } = await deleteWithRawBody(ctx, id, undefined);
    expect(status).toBe(200);
    expect(ctx.getTopicById(id)?.archived).toBe(true);
  });

  test("{ archived: true } archives as before", async () => {
    const ctx = await createTestAppContext();
    const id = await makeTopic(ctx, "archived-true");
    const { status } = await deleteWithRawBody(ctx, id, JSON.stringify({ archived: true }));
    expect(status).toBe(200);
    expect(ctx.getTopicById(id)?.archived).toBe(true);
  });

  test("{ archived: false } unarchives (reopens) as before", async () => {
    const ctx = await createTestAppContext();
    const id = await makeTopic(ctx, "archived-false");
    await deleteWithRawBody(ctx, id, JSON.stringify({ archived: true }));
    expect(ctx.getTopicById(id)?.archived).toBe(true);
    const { status } = await deleteWithRawBody(ctx, id, JSON.stringify({ archived: false }));
    expect(status).toBe(200);
    expect(ctx.getTopicById(id)?.archived).toBeFalsy();
  });
});

test.each(["single", "bulk"])("archived worktree can reopen through the %s request only with its original branch", async (mode) => {
  const ctx = await createTestAppContext();
  const fixture = realpathSync(ROOT);
  const repo = join(fixture, `repo-${mode}`);
  const root = join(fixture, `worktrees-${mode}`);
  const checkout = join(root, "chat");
  const branch = "topics/chat";
  mkdirSync(repo);
  mkdirSync(root);
  function git(cwd: string, ...args: string[]) {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv() });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "root");
  git(repo, "worktree", "add", "-q", "-b", branch, checkout, "main");
  git(repo, "worktree", "lock", "--reason", "topics:chat", checkout);
  const project = ctx.projectStore.create({ name: mode, slug: mode, path: repo });
  const worktree = ctx.worktreeStore.create({
    projectId: project.id, name: "chat", branchName: branch, baseRef: "main", mode: "branch", absPath: checkout,
  });
  ctx.worktreeStore.update(worktree.id, { status: "ready" });
  const id = await makeTopic(ctx, `chat-${mode}`);
  const topic = ctx.getTopicById(id)!;
  ctx.saveSingleTopic({ ...topic, projectPath: repo, worktreeId: worktree.id });
  const router = createTopicsRouter(ctx);
  const url = new URL("http://t.test/api/topics/bulk-archive");
  const setArchived = async (archived: boolean) => {
    if (mode === "single") return (await deleteWithRawBody(ctx, id, JSON.stringify({ archived }))).status;
    const req = new Request(url, { method: "POST", body: JSON.stringify({ projectPath: repo, archived }) });
    return (await router(req, url, url.pathname, "POST"))!.status;
  };
  expect(await setArchived(true)).toBe(200);
  expect(await runSessionReapRound({ db: ctx.db, listOnly: () => false, roots: [root], stopInside: async () => {}, probeOpenPaths: () => [] }))
    .toMatchObject({ removed: 1 });
  expect(existsSync(checkout)).toBe(false);
  expect(ctx.getTopicById(id)?.worktreeId).toBe(worktree.id);
  expect(git(repo, "branch", "--list", branch)).toBe(branch);

  git(repo, "branch", "-d", branch);
  expect(await setArchived(false)).toBe(409);
  expect(ctx.getTopicById(id)?.archived).toBe(true);
  expect(existsSync(checkout)).toBe(false);
  expect(git(repo, "branch", "--show-current")).toBe("main");

  git(repo, "branch", branch, "main");
  expect(await setArchived(false)).toBe(200);
  expect(ctx.getTopicById(id)?.archived).toBe(false);
  expect(ctx.worktreeStore.get(worktree.id)?.archivedCheckoutRef).toBeUndefined();
  expect(ctx.resolveTopicCwd(ctx.getTopicById(id))).toBe(checkout);
  expect(git(checkout, "branch", "--show-current")).toBe(branch);
});

describe("POST /api/topics/bulk-archive — a project with no chats", () => {
  async function bulk(ctx: AppContext, body: unknown) {
    const url = new URL("http://t.test/api/topics/bulk-archive");
    const res = await createTopicsRouter(ctx)(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, url.pathname, "POST");
    return { status: res!.status, body: await res!.json() };
  }

  test.each([true, false])("archived=%p answers 200 with count 0 and an empty list", async (archived) => {
    const ctx = await createTestAppContext();
    const res = await bulk(ctx, { projectPath: "/work/empty", archived });
    expect(res).toEqual({ status: 200, body: { ok: true, count: 0, topics: [] } });
  });

  test.each([{}, { projectPath: "/work/empty" }, { archived: true }, { projectPath: 7, archived: true }])(
    "%j is still refused with 400",
    async (body) => {
      expect((await bulk(await createTestAppContext(), body)).status).toBe(400);
    },
  );
});
