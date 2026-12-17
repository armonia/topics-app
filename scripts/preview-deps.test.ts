/**
 * @covers PREVIEW-DEPS-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirsMissingDeps } from "./preview-deps";

describe("dirsMissingDeps", () => {
  test("a bare worktree needs the root and client installs, root first", () => {
    const root = mkdtempSync(join(tmpdir(), "preview-deps-"));
    try {
      mkdirSync(join(root, "client"));
      writeFileSync(join(root, "package.json"), "{}");
      writeFileSync(join(root, "client", "package.json"), "{}");
      expect(dirsMissingDeps(root)).toEqual([root, join(root, "client")]);
      mkdirSync(join(root, "node_modules"));
      expect(dirsMissingDeps(root)).toEqual([join(root, "client")]);
      mkdirSync(join(root, "client", "node_modules"));
      expect(dirsMissingDeps(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
