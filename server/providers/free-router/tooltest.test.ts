/**
 * A real coding exchange through the router, ported from the standalone
 * `free-router-tooltest`: a small diff with a bug and a `run_tests` tool. The
 * model must call the tool on `tests/test_sum.py`, get the result back, and
 * close with a final answer. Here the model is a scripted upstream, so what is
 * proven is the router's half: tools and tool calls cross it intact, on both
 * turns, with the channel named in the header.
 *
 * @covers FREE-02
 */
import { describe, expect, test } from "bun:test";
import { createFreeRouter } from "./router";
import { completion, scratchUsageStore } from "./fixtures-test-support";

const tools = [{
  type: "function",
  function: {
    name: "run_tests",
    description: "Runs the tests of the given file and returns the outcome",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
}];
const diff = "--- a/src/sum.py\n+++ b/src/sum.py\n@@ def total(xs):\n-    return sum(xs) + 1\n+    return sum(xs)\n";

/** A model that calls `run_tests` first and answers once it sees the tool result. */
function scriptedModel(body: Record<string, unknown>): Response {
  const messages = body.messages as Array<{ role: string }>;
  expect((body.tools as unknown[]).length).toBe(1);
  if (messages.at(-1)?.role === "tool") return new Response(completion("Fixed: the sum added 1. Tests pass.", { prompt: 80, completion: 10 }));
  return new Response(completion("The sum added 1.", { prompt: 60, completion: 20 }, {
    tool_calls: [{ id: "call_1", type: "function", function: { name: "run_tests", arguments: '{"path":"tests/test_sum.py"}' } }],
  }));
}

describe("tool test", () => {
  test("tool call and final answer cross the router intact", async () => {
    const { store } = scratchUsageStore();
    const router = createFreeRouter({
      usage: store,
      credential: () => "k",
      fetch: (async (_url: string, init?: RequestInit) => scriptedModel(JSON.parse(String(init?.body)))) as unknown as typeof fetch,
    });
    const messages: Array<Record<string, unknown>> = [{
      role: "user",
      content: `Here is a diff fixing a bug in src/sum.py:\n${diff}\nExplain the bug in one line, then call run_tests on tests/test_sum.py to check it.`,
    }];

    const first = await router.chat({ model: "free-auto", messages, tools, max_tokens: 3000 });
    const channel = first.headers.get("X-Free-Router-Channel");
    expect(channel).toBeTruthy();
    const message = (await first.json() as { choices: Array<{ message: { content: string; tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }> }).choices[0]!.message;
    const call = message.tool_calls[0]!;
    expect(call.function.name).toBe("run_tests");
    expect(call.function.arguments).toContain("test_sum");

    messages.push({ role: "assistant", content: message.content, tool_calls: message.tool_calls });
    messages.push({ role: "tool", tool_call_id: call.id, content: "1 passed, 0 failed" });
    const second = await router.chat({ model: "free-auto", messages, tools, max_tokens: 3000 });
    expect(second.headers.get("X-Free-Router-Channel")).toBe(channel);
    const final = (await second.json() as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content;
    expect(final).toContain("Tests pass");
  });
});
