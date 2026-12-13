/**
 * @covers MACHINE-34
 */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stateFilePath } from "./state-files";

test("a state file left in the root moves below .state once, and a new file wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "state-files-"));
  try {
    writeFileSync(join(dir, "swap-freeze.json"), "old");
    const moved = stateFilePath(dir, "swap-freeze.json");
    expect(moved).toBe(join(dir, ".state", "swap-freeze.json"));
    expect(readFileSync(moved, "utf8")).toBe("old");
    expect(existsSync(join(dir, "swap-freeze.json"))).toBe(false);
    writeFileSync(join(dir, "swap-freeze.json"), "stale");
    stateFilePath(dir, "swap-freeze.json");
    expect(readFileSync(moved, "utf8")).toBe("old");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
