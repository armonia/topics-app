/** @covers RT-03 */
import { describe, expect, test } from "bun:test";
import { compact } from "./compaction";
import type { AgentMessage } from "./agent-loop";

/** A long work session in which the person said something in the middle of it. */
function sessionWithUserWords(rounds: number): AgentMessage[] {
  const msgs: AgentMessage[] = [{ role: "user", content: "Start the task." }];
  for (let i = 0; i < rounds; i++) {
    msgs.push({ role: "assistant", content: [{ type: "text", text: `round ${i}` }, { type: "tool_use", id: `t${i}`, name: "read_file", input: {} }] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "x".repeat(500) }] });
    if (i === 100) msgs.push({ role: "user", content: "by mod I mean the game modification, not AI models" });
    if (i === 100) msgs.push({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  }
  return msgs;
}

describe("compaction keeps what the person said", () => {
  test("a message of the person inside the removed stretch is quoted back, with the order to re-read it", () => {
    const c = compact(sessionWithUserWords(2_000), { windowTokens: 10_000, overheadChars: 0 });
    const head = String(c.messages[0]!.content);
    expect(head).toContain("were removed to fit the context window");
    expect(head).toContain("by mod I mean the game modification");
    expect(head).toContain("Re-read them before you ask for any clarification");
  });
});
