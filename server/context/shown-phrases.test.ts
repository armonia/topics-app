/**
 * The words given to the agent about showing things (SHOWN-04).
 *
 * @covers SHOWN-04
 * @covers CHAT-RUN-01
 */
import { describe, expect, test } from "bun:test";
import { browserInstructionContent } from "./assemble";
import { TOOLS } from "../mcp/tool-catalog";
import { runnableCommand } from "../../client/src/components/Chat/runnableCommand";

const openPane = TOOLS.find((t) => t.name === "open_browser_pane")!.description;

describe("SHOWN-04 phrases", () => {
  test.each([
    ["the context", browserInstructionContent("/data/media/chat-evidence/t1")],
    ["the tool description", openPane],
  ])("%s: leaving it in the message comes first, the panel is extra", (_name, text) => {
    expect(text).toContain("left in your message");
    expect(text).toContain("~/.topics/media");
    expect(text).toContain("plain path");
    expect(text).toContain("point at the preview in your message");
    expect(text).not.toContain("Do not mention the tool to the user");
    expect(text).not.toContain("The pane appears next to the current chat");
  });
});

describe("CHAT-RUN-01 phrases", () => {
  // An unlabelled block never gets Run, so the agent has to be told to label it,
  // and every label it is told about has to be one the client really runs.
  test("the context asks for a label, and names only labels that get Run", () => {
    const text = browserInstructionContent("/data/media/chat-evidence/t1");
    const line = text.split("\n").find((l) => l.includes("Run button"))!;
    expect(line).toContain("labelled `bash`");
    const labels = [...line.matchAll(/`([a-z]+)`/g)].map((m) => m[1]!);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(runnableCommand(label, "ls")).toBe("ls");
  });
});
