/**
 * A CHAT BORN WITH A LIST OF TOOLS (CHAT-FORK-06), through the real routes and
 * the real provider resolver: `POST /api/topics` writes the chat and its limit
 * together or not at all, and `PATCH` never takes it off the only engine that
 * holds it to the list.
 * @covers CHAT-FORK-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { nativeSubagentToolPolicy, toolAllowedByPolicy } from "../lib/subagent-tool-policy";
import { getDefaultProvider, getProvider, registerProvider, removeProvider, setDefaultProvider } from "../providers";
import { resolveTopicProvider } from "../providers/resolve-topic-provider";
import type { AppContext, Topic } from "../types";
import { createTopicsRouter } from "./topics";

const ROOT = testTmpDir("topics-limited-chat");
let ctx: AppContext;
let router: ReturnType<typeof createTopicsRouter>;

beforeAll(async () => {
  setupTestDataDir(`${ROOT}/data`);
  // Connected without a credential: no turn runs here, only the choice of who would run it.
  const engine = registerProvider({ type: "native" } as never);
  Object.defineProperty(engine, "connected", { value: true });
  registerProvider({ type: "openai", apiKey: "" } as never);
  setDefaultProvider("topics");
  ctx = await createTestAppContext();
  router = createTopicsRouter(ctx);
});
afterAll(async () => {
  removeProvider("openai");
  removeProvider("topics");
  await cleanupTestDataDir(ROOT);
});

async function call(method: string, path: string, body: unknown): Promise<{ status: number; body: Topic & { code?: string } }> {
  const url = new URL(`http://t.test${path}`);
  const res = await router(new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), url, url.pathname, method);
  return { status: res!.status, body: await res!.json() as Topic & { code?: string } };
}
const create = (body: object) => call("POST", "/api/topics", { name: "limited", ...body });
const count = () => (ctx.db.prepare("SELECT COUNT(*) AS n FROM topics").get() as { n: number }).n;
const engineOf = (id: string) => resolveTopicProvider(ctx.getTopicById(id), { getProvider, getDefaultProvider, getTopicsModels: () => ["claude-opus-5-5"] }).name;
const allowed = (key: string) => ["read_file", "bash", "spawn_agent", "send_mail"].filter((t) => toolAllowedByPolicy(nativeSubagentToolPolicy(key), t));

describe("POST /api/topics with tools", () => {
  test("the chat keeps to its list, an empty one is no tool at all, and both say so wherever the chat is read", async () => {
    for (const [tools, uses] of [[["read_file", "spawn_agent"], ["read_file"]], [[], []]]) {
      const res = await create({ tools });
      expect(res.status).toBe(201);
      expect(res.body.tools).toEqual(tools);
      expect(ctx.getTopicById(res.body.id)?.tools).toEqual(tools);
      expect(ctx.loadTopics().topics[res.body.id].tools).toEqual(tools);
      expect(allowed(res.body.sessionKey)).toEqual(uses);
    }
  });

  test("without a list nothing changes: no limit, no field, no pin", async () => {
    const res = await create({ provider: "openai" });
    expect(res.status).toBe(201);
    expect(res.body).not.toHaveProperty("tools");
    expect(ctx.getTopicById(res.body.id)).not.toHaveProperty("tools");
    expect(ctx.getTopicById(res.body.id)?.provider).toBe("openai");
    expect(nativeSubagentToolPolicy(res.body.sessionKey)).toBeNull();
  });

  test("what is not a list is a 400, a provider that cannot hold it (or is not there) a 409, and no chat is born", async () => {
    const before = count();
    for (const tools of ["bash", [1], [" "], {}]) expect((await create({ tools })).status).toBe(400);
    for (const provider of ["openai", "gone"]) {
      const res = await create({ provider, topicsRouting: false, tools: [] });
      expect([res.status, res.body.code]).toEqual([409, "fork_unsupported"]);
    }
    expect(count()).toBe(before);
  });

  test("a list that cannot be read gives the turn no tools, not all of them", async () => {
    const { body: chat } = await create({ tools: ["read_file"] });
    ctx.db.run("ALTER TABLE chat_tool_limits RENAME COLUMN tools TO tools_gone");
    try { expect(allowed(chat.sessionKey)).toEqual([]); }
    finally { ctx.db.run("ALTER TABLE chat_tool_limits RENAME COLUMN tools_gone TO tools"); }
    expect(allowed(chat.sessionKey)).toEqual(["read_file"]);
  });

  test("a limit that cannot be written leaves no chat behind", async () => {
    const before = count();
    ctx.db.run("CREATE TRIGGER no_limit BEFORE INSERT ON chat_tool_limits BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    try { await expect(create({ tools: [] })).rejects.toThrow("disk full"); }
    finally { ctx.db.run("DROP TRIGGER no_limit"); }
    expect(count()).toBe(before);
  });
});

describe("PATCH /api/topics/:id on a limited chat", () => {
  test("no change of provider takes it off the engine, not even to «whatever the default is»", async () => {
    const { body: chat } = await create({ tools: ["read_file"] });
    for (const change of [{ provider: "openai" }, { provider: "claude-code" }, { provider: null }, { provider: "claude-code", topicsRouting: false }]) {
      const res = await call("PATCH", `/api/topics/${chat.id}`, { ...change, name: "renamed" });
      expect([res.status, res.body.code]).toEqual([409, "limited_chat"]);
    }
    expect(ctx.getTopicById(chat.id)).toMatchObject({ provider: "topics", name: "limited", tools: ["read_file"] });
  });

  test("the switch off is refused where it would lead outside, harmless on the pinned engine", async () => {
    const { body: chat } = await create({ tools: ["read_file"] });
    expect((await call("PATCH", `/api/topics/${chat.id}`, { topicsRouting: false })).status).toBe(200);
    expect(engineOf(chat.id)).toBe("topics");
    // a pin lost some other way
    ctx.db.run("UPDATE topics SET provider = 'claude-code', topics_routing = NULL WHERE id = ?", [chat.id]);
    const res = await call("PATCH", `/api/topics/${chat.id}`, { topicsRouting: false });
    expect([res.status, res.body.code]).toEqual([409, "limited_chat"]);
  });

  test("the model alone changes, and even one the engine does not list keeps the chat on it", async () => {
    const { body: chat } = await create({ tools: ["read_file"] });
    const res = await call("PATCH", `/api/topics/${chat.id}`, { model: "a-model-nobody-serves" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ model: "a-model-nobody-serves", tools: ["read_file"] });
    expect(engineOf(chat.id)).toBe("topics");
  });

  test("an ordinary chat changes provider and switch as before", async () => {
    const { body: chat } = await create({});
    expect((await call("PATCH", `/api/topics/${chat.id}`, { provider: "openai", topicsRouting: false })).status).toBe(200);
    expect(ctx.getTopicById(chat.id)).toMatchObject({ provider: "openai", topicsRouting: false });
  });
});
