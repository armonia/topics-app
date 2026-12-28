/**
 * What a call says about itself while it runs.
 *
 * @covers CHAT-TOOL-20
 */
import { afterEach, expect, test } from "bun:test";
import { connectMcpServer } from "./mcp-client";
import { mcpProgressText, runningNote } from "./running-note";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("an MCP progress says what the server said, and nothing worked out", () => {
  const cases: Array<[unknown, string | null]> = [
    [{ progress: 1, total: 3, message: " Reading " }, "Reading (1/3)"],
    [{ progress: 2, total: 10 }, "2/10"],
    [{ progress: 0.256, total: 1 }, "25%"],
    [{ progress: 7 }, "7"],
    [{ progress: 7, message: "Page 7" }, "Page 7"],
    [{ message: "Starting" }, "Starting"],
    [{}, null], [null, null], [{ progress: "3" }, null], [{ progress: 1, total: 0 }, "1"],
  ];
  for (const [params, text] of cases) expect(mcpProgressText(params)).toBe(text);
});

test("the first note goes at once, then the newest one, and none after the answer", async () => {
  const seen: string[] = [];
  const note = runningNote((text) => seen.push(text));
  for (const text of ["a", "b", "c"]) note.say(text);
  expect(seen).toEqual(["a"]);
  await Bun.sleep(300);
  expect(seen).toEqual(["a", "c"]);
  note.say("d");
  note.stop();
  await Bun.sleep(300);
  expect(seen).toEqual(["a", "c"]);
});

test("a server is asked for progress only when somebody reads it, and each call hears its own", async () => {
  const metas: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { _meta?: { progressToken: string } } };
    if (msg.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } });
    metas.push(msg.params?._meta);
    const token = msg.params?._meta?.progressToken;
    const events = [
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "someone-else", message: "not yours" } },
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, message: "yours" } },
      { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } },
    ];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const conn = await connectMcpServer("s", { type: "http", url: "http://mcp.test/" });
  const heard: unknown[] = [];
  await conn.callTool("t", {}, (params) => heard.push(mcpProgressText(params)));
  expect(heard).toEqual(["yours"]);
  await conn.callTool("t", {});
  expect(metas).toEqual([{ progressToken: "topics-1" }, undefined]);
});
