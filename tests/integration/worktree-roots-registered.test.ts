/**
 * GET /api/topics places a worktree under its REGISTERED project even when
 * that project has no live chat.
 *
 * @covers WORKTREE-STD-05
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import { createTopicsRouter } from "../../server/routes/topics";
import { gitEnv } from "../setup/bun-test-preload";

const ROOT = testTmpDir("worktree-roots-registered");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

describe("worktreeRoots of the list", () => {
  test("a registered project with no chats claims the chat living in its worktree", async () => {
    mkdirSync(ROOT, { recursive: true });
    const base = realpathSync(ROOT);
    const main = join(base, "practice-flows");
    const linked = join(base, "ui-app");
    const git = (...args: string[]) => execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore", env: gitEnv() });
    execFileSync("git", ["init", "-q", main], { env: gitEnv() });
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", "-b", "ui", linked);

    const ctx = await createTestAppContext();
    ctx.projectStore.create({ name: "practice-flows", slug: "practice-flows", path: main });
    const router = createTopicsRouter(ctx);
    const call = async (method: string, path: string, body?: unknown) => {
      const url = new URL(`http://topics.test${path}`);
      const req = new Request(url.toString(), { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const res = await router(req, url, url.pathname, method);
      if (!res?.ok) throw new Error(`${method} ${path}: ${res?.status}`);
      return res.json() as Promise<Record<string, any>>;
    };
    await call("POST", "/api/topics", { name: "in the worktree", projectPath: linked });
    expect((await call("GET", "/api/topics")).worktreeRoots).toEqual({ [linked]: main });
  });
});
