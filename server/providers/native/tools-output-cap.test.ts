/** @covers CHAT-NTOOL-07 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool, COMMAND_HEAD_CHARS, COMMAND_TAIL_CHARS } from "./tools";

const dir = mkdtempSync(join(tmpdir(), "tools-output-cap-"));

describe("bash output cap", () => {
  test("a huge output is cut in the middle: the start and the END survive", async () => {
    const r = await executeTool("bash", { command: "seq 1 200000; echo FINAL-VERDICT" }, { workspace: dir });
    expect(r.content.length).toBeLessThan(COMMAND_HEAD_CHARS + COMMAND_TAIL_CHARS + 400);
    expect(r.content.startsWith("1\n2\n")).toBe(true);
    expect(r.content).toContain("troncato");
    expect(r.content.trimEnd().endsWith("FINAL-VERDICT")).toBe(true);
  });

  test("a small output is returned untouched", async () => {
    const r = await executeTool("bash", { command: "echo hi" }, { workspace: dir });
    expect(r.content).toBe("hi");
  });
});
