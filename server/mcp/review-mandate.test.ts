/** @covers KANBAN-REVIEW-TOOL-01 */
import { describe, expect, test } from "bun:test";
import rustCatalog from "../../native/server-mcp/src/catalog.json";
import { TOOLS } from "./tool-catalog";

type Tool = { name: string; description?: string };

describe("review_task mandate", () => {
  for (const [server, tools] of [["Bun", TOOLS], ["Rust", rustCatalog]] as [string, unknown][]) {
    test(`${server}: waits on CI with wait_for_pr and tests one file with review-test`, () => {
      const list = (Array.isArray(tools) ? tools : (tools as { tools: Tool[] }).tools) as Tool[];
      const text = list.find((t) => t.name === "review_task")?.description ?? "";
      expect(text).toContain("wait_for_pr with until=checks_done and end your turn");
      expect(text).toContain("review-test command, if present on this machine");
    });
  }
});
