/**
 * A chat created for the person through POST /api/topics inside a project (it
 * arrives with its first message, or asks for `listed`) is listed, so the
 * sidebar shows it under its project even if nobody opens it. A bare project
 * chat stays tab-driven (TOPIC-09).
 * @covers TOPIC-LISTED-01
 */
import { describe, expect, test, beforeAll } from "bun:test";
import { setupTestDataDir, createTestAppContext, testTmpDir } from "./helpers";

const TEST_DATA = testTmpDir("topic-listed-data");

beforeAll(() => setupTestDataDir(TEST_DATA));

describe("TOPIC-LISTED-01: a chat created for the person is listed", () => {
  test("POST marks a handed-over project chat listed, a bare one is not, PATCH clears it", async () => {
    const { createTopicsRouter } = await import("../../server/routes/topics");
    const ctx = await createTestAppContext();
    (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
    (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
    const router = createTopicsRouter(ctx);
    const call = async (method: string, path: string, body?: unknown) => {
      const url = new URL(`http://h${path}`);
      const init: RequestInit = { method, headers: { "content-type": "application/json" } };
      if (body !== undefined) init.body = JSON.stringify(body);
      return (await router(new Request(url, init), url, path, method))!;
    };
    const listed = async () => {
      const list = (await (await call("GET", "/api/topics")).json()) as { topics: Record<string, { listed?: boolean }> };
      return Object.fromEntries(Object.entries(list.topics).map(([id, t]) => [id, t.listed === true]));
    };

    const inProject = (await (await call("POST", "/api/topics", { name: "Handed over", projectPath: TEST_DATA, initialMessage: "Pick up the work" })).json()) as { id: string; listed?: boolean };
    const asked = (await (await call("POST", "/api/topics", { name: "Asked", projectPath: TEST_DATA, listed: true })).json()) as { id: string };
    const bare = (await (await call("POST", "/api/topics", { name: "Bare", projectPath: TEST_DATA })).json()) as { id: string };
    const loose = (await (await call("POST", "/api/topics", { name: "Loose", initialMessage: "No project" })).json()) as { id: string };
    expect(inProject.listed).toBe(true);

    expect(await listed()).toMatchObject({ [inProject.id]: true, [asked.id]: true, [bare.id]: false, [loose.id]: false });

    expect((await call("PATCH", `/api/topics/${inProject.id}`, { listed: false })).status).toBe(200);
    expect((await listed())[inProject.id]).toBe(false);

    const { closeDatabase } = await import("../../scripts/lib/db/db");
    closeDatabase();
  });
});

describe("TOPIC-LISTED-01: what counts as a chat already listed", () => {
  test("@covers TOPIC-LISTED-01 an unlisted chat there does not stop the newcomer from being listed", async () => {
    const { listIfOnlyProjectChat } = await import("../../server/lib/project-listing");
    const chat = (id: string, extra: Record<string, unknown> = {}) => ({ id, projectPath: "/w/app", ...extra }) as unknown as import("../../server/types").Topic;
    const run = (others: ReturnType<typeof chat>[], entering = chat("new"), cardIds: string[] = []) => {
      const all = new Map([...others, entering].map((t) => [t.id, t]));
      const db = { query: () => ({ get: (id: string) => (cardIds.includes(id) ? {} : null) }) };
      return listIfOnlyProjectChat({ db: db as never, topicIdsInProject: () => [...all.keys()], getTopicById: (id) => all.get(id) ?? null }, entering);
    };

    expect(run([chat("never-opened")])).toBe(true);
    expect(run([chat("shown", { listed: true })])).toBe(false);
    // Listed sub-agents and card sessions have no row of their own under the project.
    expect(run([chat("sub", { listed: true, subagentOf: "x" })])).toBe(true);
    expect(run([chat("card", { listed: true })], chat("new"), ["card"])).toBe(true);
    // And they are never marked themselves.
    expect(run([], chat("new", { subagentOf: "x" }))).toBe(false);
    expect(run([], chat("new"), ["new"])).toBe(false);
  });
});
