/**
 * What `send_to_agent` says of a follow-up to a child on a node.
 * @covers SUBAGENT-27
 */
import { expect, test } from "bun:test";
import { callSendToAgent, type ParsedArgs } from "./topics-mcp-server";

const say = (body: unknown) => callSendToAgent(
  { sessionKey: "topic:p", gateway: "http://topics.test" } as unknown as ParsedArgs,
  { agent_id: "kid", input: "go on" },
  (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch,
);

test("a follow-up that raised the ceiling says it was sent, and what did not come along", async () => {
  const out = await say({ ok: true, sent: 5, resumed: true, raised: true, note: "The work of the earlier run run-1 was not recovered." });
  expect(out).toStartWith("sent to kid");
  expect(out).toContain("was not recovered");
});

test("a raise with nothing sent still says so", async () => {
  expect(await say({ ok: true, sent: 0, raised: true })).toContain("nothing was sent");
});
