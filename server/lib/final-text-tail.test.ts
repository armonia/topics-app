/**
 * What of a provider's final text the row lacks (card b0fb391e).
 * @covers CHAT-PERSIST-03
 */
import { describe, expect, test } from "bun:test";
import { missingFinalText } from "./final-text-tail";
import type { ContentBlock, ToolCall } from "../types";

const tool = (id: string): ContentBlock => ({ kind: "tool", toolCall: { id, name: "Bash", args: {}, status: "success" } as ToolCall });
const text = (t: string): ContentBlock => ({ kind: "text", text: t });

describe("missingFinalText", () => {
  test("nothing to add without a final text", () => {
    expect(missingFinalText("", [tool("t1")], undefined)).toBe("");
    expect(missingFinalText("", [tool("t1")], "  ")).toBe("");
  });

  test("a final text the stream never carried is added whole after the tools", () => {
    expect(missingFinalText("", [{ kind: "thinking", text: "hm" }, tool("t1")], "Answer.")).toBe("Answer.");
    expect(missingFinalText("Checking. ", [text("Checking. "), tool("t1"), tool("t2")], "Done.")).toBe("Done.");
  });

  test("only the part the final round has not streamed yet", () => {
    expect(missingFinalText("Checking. Do", [text("Checking. "), tool("t1"), text("Do")], "Done.")).toBe("ne.");
  });

  test("a whole-answer final text adds only what follows the content", () => {
    expect(missingFinalText("Hello", [text("Hello")], "Hello world")).toBe(" world");
  });

  test("a final text the row already has is not added again", () => {
    expect(missingFinalText("Checking. Done.", [text("Checking. "), tool("t1"), text("Done.")], "Done.")).toBe("");
    expect(missingFinalText("All of it\n", [text("All of it\n")], "All of it")).toBe("");
  });

  test("a final text that does not continue the final round is left alone", () => {
    expect(missingFinalText("Checking. Other", [text("Checking. "), tool("t1"), text("Other")], "Done.")).toBe("");
  });
});
