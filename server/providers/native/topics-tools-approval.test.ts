/** @covers SUBAGENT-41 */
import { describe, expect, test } from "bun:test";
import { topicsToolSpecs } from "./topics-tools";
import { toolsForProfile } from "../../mcp/topics-mcp-server";

describe("the CLI's permission tool", () => {
  for (const profile of [undefined, "dispatch"]) {
    test(`profile ${profile ?? "chat"}: kept in tools/list for the CLI, not offered to the native model`, () => {
      expect(toolsForProfile(profile).map((t) => t.name)).toContain("approval_prompt");
      expect(topicsToolSpecs(profile).map((t) => t.name)).not.toContain("approval_prompt");
    });
  }
});
