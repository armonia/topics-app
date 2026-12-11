/**
 * @covers EXTSESS-08
 */
import { describe, test, expect } from "bun:test";
import { importerFor } from "./transcript-importers";

const line = (o: object) => JSON.stringify(o);

describe("jcode importer", () => {
  test("keeps the very first user message, the tool call and its result", () => {
    const text = [
      line({ meta: { id: "session_x", working_dir: "/w" } }),
      line({ message: { id: "m1", role: "user", content: [{ type: "text", text: "ci sei?" }], timestamp: "2026-12-11T12:03:00Z" } }),
      line({ messages: [
        { id: "m2", role: "assistant", content: [{ type: "text", text: "si" }, { type: "tool_use", id: "t1", name: "bash", input: { cmd: "ls" } }], timestamp: "2026-12-11T12:03:05Z" },
        { id: "m3", role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a b" }] },
      ] }),
      line({ message: { id: "m1", role: "user", content: "ci sei?" } }),
    ].join("\n");
    const msgs = importerFor("jcode")!.parse(text);
    expect(msgs.map((m) => [m.role, m.content])).toEqual([["user", "ci sei?"], ["assistant", "si"]]);
    expect(msgs[1]!.toolCalls![0]!.result).toBe("a b");
    expect(msgs[1]!.parentId).toBe(msgs[0]!.id);
  });
});

describe("codex importer", () => {
  test("skips injected context, joins tool output to its call", () => {
    const item = (payload: object, timestamp = "2026-12-11T10:00:00Z") => line({ type: "response_item", timestamp, payload });
    const text = [
      line({ type: "session_meta", payload: { id: "s" } }),
      item({ type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /w" }] }),
      item({ type: "message", role: "user", content: [{ type: "input_text", text: "fix it" }] }),
      item({ type: "function_call", call_id: "c1", name: "shell", arguments: "{\"cmd\":\"ls\"}" }),
      item({ type: "function_call_output", call_id: "c1", output: "ok" }),
      item({ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }),
    ].join("\n");
    const msgs = importerFor("codex")!.parse(text);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(msgs[0]!.content).toBe("fix it");
    expect(msgs[1]!.toolCalls![0]!.result).toBe("ok");
  });
});

test("claude-code stays registered", () => {
  expect(importerFor("claude-code")).toBeDefined();
  expect(importerFor("nope")).toBeUndefined();
});
