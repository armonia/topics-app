/**
 * A project a sub-agent creates or opens is in the sidebar (23/12: a sub-agent
 * of an agent's chat created one and it could not be found). The real router
 * and database with a `subagents` row, then the sidebar builder over what
 * `GET /api/topics` answers, with no tab and no pin: what a reload draws.
 *
 * @covers TOPIC-LISTED-01
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";
import { createTopicsRouter } from "../../server/routes/topics";
import { archiveEndedChildChats, configureNativeSubagents, sendToNativeChild, stopNativeChild, _resetNativeSubagents } from "../../server/lib/native-subagents";
import { getSubagent, insertSubagent, setSubagentState } from "../../server/lib/subagent-store";
import { buildSidebarItems } from "../../client/src/lib/buildSidebarItems";
import type { Topic as ClientTopic } from "../../client/src/types";

const ROOT = testTmpDir("subagent-project-sidebar");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));
afterEach(() => {
  configureNativeSubagents(null);
  _resetNativeSubagents();
});

async function harness() {
  const ctx = await createTestAppContext();
  const router = createTopicsRouter(ctx);
  const call = async (method: string, path: string, body?: unknown) => {
    const url = new URL(`http://topics.test${path}`);
    const init: RequestInit = { method, headers: { "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await router(new Request(url.toString(), init), url, url.pathname, method);
    if (!res?.ok) throw new Error(`${method} ${path}: ${res?.status}`);
    return res.json() as Promise<Record<string, any>>;
  };
  configureNativeSubagents({
    route: async () => new Response(null, { status: 200 }),
    isBusy: () => false,
    getTopicBySessionKey: ctx.getTopicBySessionKey,
    saveTopic: (t: Parameters<typeof ctx.saveSingleTopic>[0]) => ctx.saveSingleTopic(t),
    loadMessages: () => [],
    engineReady: () => true,
  } as never);

  /** A chat, in `projectPath` when given, written the way the server does. */
  const chat = async (name: string, projectPath?: string) => {
    const made = await call("POST", "/api/topics", { name });
    if (projectPath) ctx.saveSingleTopic({ ...ctx.getTopicById(made.id)!, projectPath });
    return ctx.getTopicById(made.id)!;
  };
  /** A native sub-agent of `parent`: its chat and its `subagents` row. */
  const subagent = async (parentKey: string, projectPath?: string) => {
    const child = await chat("child", projectPath);
    insertSubagent(ctx.db as never, {
      id: child.id, parentSessionKey: parentKey, name: "child", model: null, agentType: null, effort: null,
      promptSnippet: "p", cwd: ROOT, branch: null, claudeSessionId: null,
      runtime: "topics", sessionKey: child.sessionKey, createdAt: new Date().toISOString(),
    });
    return ctx.getTopicById(child.id)!;
  };
  const agentChat = () => chat("Jarvis", `${ROOT}/.topics/agents/jarvis`);
  /** The turn ended more than a day ago and the hourly sweep runs. */
  const endAndSweep = (id: string) => {
    setSubagentState(ctx.db as never, id, "retired", new Date(Date.now() - 48 * 3_600_000).toISOString());
    archiveEndedChildChats();
  };
  /** The project's row as a freshly loaded window with no tab and no pin draws it. */
  const project = async (projectPath: string) => {
    const { topics } = await call("GET", "/api/topics");
    const items = buildSidebarItems({ topics: topics as Record<string, ClientTopic>, workspaceProjects: [], terminalSessions: [], showArchived: false, openPanels: [], projectOpenPanes: {} });
    return items.find((i) => i.id === `project:${projectPath}`)?.children?.map((c) => c.id) ?? null;
  };
  const createProject = async (sessionKey: string) =>
    (await call("POST", `/api/sessions/${encodeURIComponent(sessionKey)}/create-project`, { name: `Scope${crypto.randomUUID().slice(0, 8)}` })).projectPath as string;
  const openProject = (sessionKey: string, ref: string) =>
    call("POST", `/api/sessions/${encodeURIComponent(sessionKey)}/open-project`, { ref });
  const rowOf = (id: string) => getSubagent(ctx.db as never, id)!;
  /** The child's turn is over. */
  const finish = (id: string) => setSubagentState(ctx.db as never, id, "retired", new Date().toISOString());
  /** `stop_agent`, as the terminal route calls it on a native child. */
  const stopAgent = (id: string) => stopNativeChild(rowOf(id), { archive: true });
  /** `send_to_agent`: the parent gives the child another turn. */
  const sendToAgent = (id: string) => sendToNativeChild(rowOf(id), "go on");
  return { ctx, call, chat, subagent, agentChat, endAndSweep, finish, stopAgent, sendToAgent, project, createProject, openProject };
}

describe("a project made by a sub-agent", () => {
  test("under an agent's chat: the project shows, survives the child's end, and stays gone once archived", async () => {
    const h = await harness();
    const parent = await h.agentChat();
    const child = await h.subagent(parent.sessionKey, parent.projectPath);
    const projectPath = await h.createProject(child.sessionKey);
    try {
      expect(await h.project(projectPath)).toEqual([child.id]);
      h.endAndSweep(child.id);
      expect(h.ctx.getTopicById(child.id)?.archived).toBe(false);
      expect(await h.project(projectPath)).toEqual([child.id]);

      await h.call("POST", "/api/topics/bulk-archive", { projectPath, archived: true });
      expect(await h.project(projectPath)).toBeNull();
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  test("stop_agent leaves the project in the sidebar, and a resume keeps it there", async () => {
    const h = await harness();
    const parent = await h.agentChat();
    const child = await h.subagent(parent.sessionKey);
    const projectPath = await h.createProject(child.sessionKey);
    try {
      h.finish(child.id);
      await h.stopAgent(child.id);
      expect(h.ctx.getTopicById(child.id)?.archived).toBe(false);
      expect(await h.project(projectPath)).toEqual([child.id]);
      await h.sendToAgent(child.id);
      expect(await h.project(projectPath)).toEqual([child.id]);
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  test("archived by the person, a resume by the parent does not put the project back", async () => {
    const h = await harness();
    const parent = await h.agentChat();
    const child = await h.subagent(parent.sessionKey);
    const projectPath = await h.createProject(child.sessionKey);
    try {
      h.finish(child.id);
      await h.call("POST", "/api/topics/bulk-archive", { projectPath, archived: true });
      await h.sendToAgent(child.id);
      expect(h.ctx.getTopicById(child.id)?.archived).toBe(false);
      expect(await h.project(projectPath)).toBeNull();
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  test("two chats asked for one project: archiving the first leaves it to the second", async () => {
    const h = await harness();
    const parent = await h.agentChat();
    const first = await h.subagent(parent.sessionKey);
    const projectPath = await h.createProject(first.sessionKey);
    try {
      const second = await h.chat("second");
      await h.openProject(second.sessionKey, projectPath.split("/").pop()!);
      h.ctx.saveSingleTopic({ ...h.ctx.getTopicById(first.id)!, archived: true });
      expect(await h.project(projectPath)).toEqual([second.id]);
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  test("under an ordinary chat whose row is closed: the project shows too", async () => {
    const h = await harness();
    const parent = await h.chat("parent");
    const child = await h.subagent(parent.sessionKey);
    const projectPath = await h.createProject(child.sessionKey);
    try {
      expect(await h.project(projectPath)).toEqual([child.id]);
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  test("open_project on a project whose chats only follow their tabs keeps it in the sidebar", async () => {
    const h = await harness();
    const folder = `${ROOT}/opened`;
    mkdirSync(folder, { recursive: true });
    await h.chat("tab-driven", folder);
    const parent = await h.agentChat();
    const child = await h.subagent(parent.sessionKey);
    await h.openProject(child.sessionKey, "opened");
    const projectPath = h.ctx.getTopicById(child.id)!.projectPath!;
    expect(await h.project(projectPath)).toEqual([child.id]);
  });

  test("a sub-agent that only works in a folder does not show, however it got there", async () => {
    const h = await harness();
    const parent = await h.agentChat();
    const born = await h.subagent(parent.sessionKey, `${ROOT}/worked-in`);
    expect(await h.project(`${ROOT}/worked-in`)).toBeNull();
    await h.call("PATCH", `/api/topics/${born.id}`, { projectPath: `${ROOT}/patched` });
    expect(h.ctx.getTopicById(born.id)?.listed).toBeUndefined();
    expect(await h.project(`${ROOT}/patched`)).toBeNull();
    h.endAndSweep(born.id);
    expect(h.ctx.getTopicById(born.id)?.archived).toBe(true);
  });
});
