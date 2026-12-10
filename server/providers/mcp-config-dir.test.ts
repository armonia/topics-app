/**
 * @covers CCLI-11
 */
import { describe, it, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpConfigDir, mcpConfigPathForSession } from "./claude-code-session";

// The MCP config dir must follow TMPDIR as it is when the file is written, not as it was when the module
// loaded: CI gives each job its own TMPDIR and flags anything written to the real /tmp.
describe("mcpConfigDir", () => {
  it("follows a TMPDIR set after the module loaded", () => {
    const before = process.env.TMPDIR;
    const dir = mkdtempSync(join(tmpdir(), "mcp-dir-"));
    try {
      process.env.TMPDIR = dir;
      expect(mcpConfigDir()).toBe(join(dir, "topics-mcp"));
      expect(mcpConfigPathForSession("topic:x1").startsWith(join(dir, "topics-mcp"))).toBe(true);
    } finally {
      if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(existsSync(dir)).toBe(false);
  });
});
