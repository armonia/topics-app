/**
 * The check before the GC removes or frees a folder: ignored files of its own keep it.
 * @covers WORKTREE-STD-03
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { firstOwnIgnored, ignoredPaths } from "./own-ignored-file";

describe("own ignored file", () => {
  test("parses porcelain ignored lines", () => {
    expect(ignoredPaths("!! node_modules/\n?? new.txt\n!! .env\n")).toEqual(["node_modules", ".env"]);
  });
  test("regenerable paths never count, an own file does", () => {
    expect(firstOwnIgnored(["node_modules", "a/dist", "x.log", "b/.DS_Store", "tsconfig.tsbuildinfo", "c/__pycache__"], "/nope", null)).toBeNull();
    expect(firstOwnIgnored(["node_modules", ".claude/settings.local.json"], "/nope", null)).toBe(".claude/settings.local.json");
  });
  test("a byte-identical copy in the main checkout does not count, a different one does", () => {
    const d = mkdtempSync(join(tmpdir(), "own-ign-"));
    try {
      mkdirSync(join(d, "wt")); mkdirSync(join(d, "main"));
      writeFileSync(join(d, "wt", ".env"), "A=1\n"); writeFileSync(join(d, "main", ".env"), "A=1\n");
      expect(firstOwnIgnored([".env"], join(d, "wt"), join(d, "main"))).toBeNull();
      writeFileSync(join(d, "wt", ".env"), "A=2\n");
      expect(firstOwnIgnored([".env"], join(d, "wt"), join(d, "main"))).toBe(".env");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
