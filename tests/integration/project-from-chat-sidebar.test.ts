/**
 * A project a chat creates is in the sidebar with no tab ever opened (23/12:
 * a chat launched by another agent created a project and the sidebar showed
 * nothing). The real router and database, then the real sidebar builder with
 * nothing open.
 *
 * @covers TOPIC-LISTED-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import { createTopicsRouter } from "../../server/routes/topics";
import { buildSidebarItems } from "../../client/src/lib/buildSidebarItems";
import { agentTopicIds } from "../../client/src/lib/agentSessions";
import type { Topic as ClientTopic } from "../../client/src/types";

const ROOT = testTmpDir("project-from-chat-sidebar");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

async function harness() {
  const ctx = await createTestAppContext();
  const router = createTopicsRouter(ctx);
  const call = async (method: string, path: string, body: unknown) => {
    const url = new URL(`http://topics.test${path}`);
    const req = new Request(url.toString(), { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const res = await router(req, url, url.pathname, method);
    if (!res?.ok) throw new Error(`${method} ${path}: ${res?.status}`);
    return res.json() as Promise<Record<string, any>>;
  };
  /** The project's chat rows as a window with no tab at all draws them. */
  const rows = (projectPath: string) => {
    const topics = ctx.loadTopics().topics as unknown as Record<string, ClientTopic>;
    const items = buildSidebarItems({ topics, workspaceProjects: [], terminalSessions: [], showArchived: false, openPanels: [], projectOpenPanes: {} });
    return (items.find((i) => i.id === `project:${projectPath}`)?.children ?? []).map((c) => c.id);
  };
  return { ctx, call, rows };
}

describe("a project made from a chat that no tab holds", () => {
  test("create-project lists the chat, and the sidebar shows the project", async () => {
    const h = await harness();
    const chat = await h.call("POST", "/api/topics", { name: "launched by an agent" });
    const made = await h.call("POST", `/api/sessions/${encodeURIComponent(chat.sessionKey)}/create-project`, { name: `Scope${Date.now()}` });
    try {
      expect(h.ctx.getTopicById(chat.id)?.listed).toBe(true);
      expect(h.rows(made.projectPath)).toEqual([chat.id]);
    } finally {
      rmSync(made.projectPath, { recursive: true, force: true });
    }
  });

  test("a chat bound to a project with no other chat is listed; one joining others stays tab-driven", async () => {
    const h = await harness();
    const loose = await h.call("POST", "/api/topics", { name: "loose" });
    const patched = await h.call("PATCH", `/api/topics/${loose.id}`, { projectPath: `${ROOT}/patched` });
    expect(h.rows(patched.projectPath)).toEqual([loose.id]);

    const second = await h.call("POST", "/api/topics", { name: "second" });
    await h.call("PATCH", `/api/topics/${second.id}`, { projectPath: `${ROOT}/patched` });
    expect(h.ctx.getTopicById(second.id)?.listed).toBeUndefined();
    expect(h.rows(patched.projectPath)).toEqual([loose.id]);
  });

  test("a chat born bare in a project keeps following its tab (TOPIC-09)", async () => {
    const h = await harness();
    const born = await h.call("POST", "/api/topics", { name: "born", projectPath: `${ROOT}/born` });
    expect(born.listed).toBeUndefined();
  });
});

describe("a chat an agent's chat creates for a project", () => {
  test("sits under that project, not with the agent, and is still there once its turn is over", async () => {
    const h = await harness();
    const made = await h.call("POST", "/api/topics", { name: "Jarvis" });
    h.ctx.saveSingleTopic({ ...h.ctx.getTopicById(made.id)!, projectPath: `${ROOT}/.topics/agents/jarvis` });
    // The hand-off as an agent sends it: a project and a first message, no tab.
    const handed = await h.call("POST", "/api/topics", { name: "Fix the build", projectPath: `${ROOT}/handed`, initialMessage: "Pick up the work" });
    const withAgent = () => agentTopicIds(h.ctx.loadTopics().topics as unknown as Record<string, ClientTopic>);

    expect(h.rows(handed.projectPath)).toEqual([handed.id]);
    expect(withAgent().has(handed.id)).toBe(false);
    expect(withAgent().has(made.id)).toBe(true);

    // A later turn and a rename rewrite the row: neither may drop it.
    await h.call("PATCH", `/api/topics/${handed.id}`, { name: "Fix the build, done" });
    expect(h.rows(handed.projectPath)).toEqual([handed.id]);
  });
});
