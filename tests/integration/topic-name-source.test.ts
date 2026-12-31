/**
 * Who named a chat, through the routes: creating and renaming say it, and a
 * provisional name from the window never lands on one the person wrote.
 * @covers CHAT-NAME-01
 */
import { beforeAll, expect, test } from "bun:test";
import { createTestAppContext, setupTestDataDir, testTmpDir } from "./helpers";

beforeAll(() => setupTestDataDir(testTmpDir("topic-name-source-data")));

test("CHAT-NAME-01: a rename makes the name the person's, and no provisional name takes it back", async () => {
  const { createTopicsRouter } = await import("../../server/routes/topics");
  const ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: unknown) => void }).broadcastToAll = () => {};
  (ctx as { broadcastToTopicSubscribers: (id: string, m: unknown) => void }).broadcastToTopicSubscribers = () => {};
  const router = createTopicsRouter(ctx);
  const call = async (method: string, path: string, body: unknown) => {
    const url = new URL(`http://h${path}`);
    const res = await router(new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), url, path, method);
    return (await res!.json()) as { id: string; name: string; nameSource?: string };
  };
  const { id, nameSource } = await call("POST", "/api/topics", { name: "New Chat" });
  expect(nameSource).toBe("auto");
  const rename = (body: object) => call("PATCH", `/api/topics/${id}`, body);
  expect(await rename({ name: "Potresti sistemare i rimborsi di", nameSource: "auto" })).toMatchObject({ name: "Potresti sistemare i rimborsi di", nameSource: "auto" });
  expect((await rename({ color: "#123456" })).nameSource).toBe("auto");
  const named = await rename({ name: "Rimborsi" });
  expect(named.name).toBe("Rimborsi");
  expect(named.nameSource).toBeUndefined();
  expect(await rename({ name: "Potresti sistemare", nameSource: "auto" })).toMatchObject({ name: "Rimborsi" });

  expect((await call("POST", "/api/topics", { name: "Passaggio di consegne" })).nameSource).toBeUndefined();
  expect((await call("POST", "/api/topics", { name: "Potresti sistemare", nameSource: "auto" })).nameSource).toBe("auto");
  const { closeDatabase } = await import("../../scripts/lib/db/db");
  closeDatabase();
});
