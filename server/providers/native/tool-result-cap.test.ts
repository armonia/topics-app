/**
 * Per-result cap: head and tail with an omission line, configurable total.
 * @covers TOOLCAP-01
 */
import { describe, expect, test } from "bun:test";
import { clipToolResult, resultCaps, DEFAULT_RESULT_CAP_CHARS } from "./compaction";

describe("tool result cap", () => {
  test("a result over the cap keeps head and tail with the omission line", () => {
    const { head, tail } = resultCaps({ TOPICS_TOOL_RESULT_CAP_CHARS: "12000" });
    const out = clipToolResult("H".repeat(20_000) + "T".repeat(20_000), head, tail);
    expect(out.startsWith("H".repeat(head))).toBe(true);
    expect(out.endsWith("T".repeat(tail))).toBe(true);
    expect(out).toContain("28000 chars omitted");
  });

  test("the configured total is head plus tail", () => {
    const { head, tail } = resultCaps({ TOPICS_TOOL_RESULT_CAP_CHARS: "12000" });
    expect(head + tail).toBe(12_000);
  });

  test("garbage or unset falls back to the default", () => {
    for (const v of [undefined, "abc", "0", "-5", "10"]) {
      const { head, tail } = resultCaps({ TOPICS_TOOL_RESULT_CAP_CHARS: v });
      expect(head + tail).toBe(DEFAULT_RESULT_CAP_CHARS);
    }
  });
});
