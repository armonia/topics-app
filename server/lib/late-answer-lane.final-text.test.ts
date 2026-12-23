/**
 * A TURN CLOSED FROM OUTSIDE STILL GETS ITS FINAL TEXT (card b0fb391e).
 *
 * The stale sweeper, a watchdog or the end of a reattach leg closes the row
 * while the turn runs on. The final prose then reaches the route only in the
 * end message, with no delta before it: that end used to count as "the turn
 * ending twice" and was left alone, so the row stayed with tools and no text.
 *
 * @covers CHAT-PERSIST-03
 */
import { describe, expect, test } from "bun:test";
import { createLateAnswerLane } from "./late-answer-lane";
import { guardFinalizedTurn } from "./finalized-turn-guard";
import type { ContentBlock, StoredMessage } from "../types";
import type { StreamHandler } from "../providers/types";

function bench(rowContent: string, rowBlocks: ContentBlock[]) {
  const row = { content: rowContent, blocks: rowBlocks, thinking: "" } as unknown as StoredMessage;
  const state = { content: rowContent, thinking: "", saved: [] as Array<{ content: string; blocks: ContentBlock[] }> };
  const blocks: ContentBlock[] = [];
  const lane = createLateAnswerLane({
    sessionKey: "topic:t", rowId: () => "row", directAnswer: () => false, isClosed: () => true,
    readRow: () => row, blocks,
    content: { get: () => state.content, set: (v) => { state.content = v; } },
    thinking: { get: () => state.thinking, set: (v) => { state.thinking = v; } },
    appendTextBlock: (text) => { const last = blocks.at(-1); if (last?.kind === "text") last.text += text; else blocks.push({ kind: "text", text }); },
    appendThinkingBlock: () => {}, setBlocksBytes: () => {},
    save: () => { state.saved.push({ content: state.content, blocks: structuredClone(blocks) }); },
    broadcast: () => {}, finalText: (m) => (typeof (m as { result?: unknown })?.result === "string" ? (m as { result: string }).result : null),
    saveEvery: 10, onOpen: () => {}, onClose: () => {},
  });
  const handler = guardFinalizedTurn({ onDone: () => {}, onAborted: () => {}, onToolResult: () => {} } as unknown as StreamHandler, () => true, lane) as StreamHandler;
  return { state, blocks, handler };
}

const tool = (id: string): ContentBlock => ({ kind: "tool", toolCall: { id, name: "Bash", status: "success" } } as unknown as ContentBlock);

describe("final text after a close from outside", () => {
  test("tools then final text, delivered only in the end message: the row gets it in content and blocks", () => {
    const b = bench("", [tool("t1")]);
    b.handler.onDone?.({ result: "The answer." } as never);
    expect(b.state.content).toBe("The answer.");
    expect(b.blocks.some((x) => x.kind === "text" && x.text === "The answer.")).toBe(true);
    expect(b.state.saved.length).toBe(1);
  });

  test("two rounds of tools: the text lands once, after the last tool", () => {
    const b = bench("", [tool("t1"), tool("t2")]);
    b.handler.onDone?.({ result: "Final prose." } as never);
    expect(b.state.content).toBe("Final prose.");
    expect(b.blocks.filter((x) => x.kind === "text")).toHaveLength(1);
  });

  test("an end whose text the row already has stays the turn ending twice: nothing is added", () => {
    const b = bench("Already here.", [tool("t1"), { kind: "text", text: "Already here." } as ContentBlock]);
    b.handler.onDone?.({ result: "Already here." } as never);
    expect(b.state.content).toBe("Already here.");
    expect(b.state.saved.length).toBe(0);
  });

  test("a command's result after the close, then the end: the last round's prose already on the row is not written again", () => {
    const b = bench("First. Second. ", [{ kind: "text", text: "First. " } as ContentBlock, tool("t1"), { kind: "text", text: "Second. " } as ContentBlock, tool("t2")]);
    b.handler.onToolResult?.("t2", "stopped", true as never);
    b.handler.onAborted?.({ result: "Second. " } as never);
    expect(b.state.content).toBe("First. Second. ");
    expect(b.blocks.filter((x) => x.kind === "text")).toHaveLength(2);
  });

  test("a command's result after the close, then an end with prose the row lacks: it is kept", () => {
    const b = bench("First. ", [{ kind: "text", text: "First. " } as ContentBlock, tool("t1")]);
    b.handler.onToolResult?.("t1", "ok");
    b.handler.onDone?.({ result: "The answer." } as never);
    expect(b.state.content).toBe("First. \n\nThe answer.");
  });
});
