/**
 * @covers SYSTEM-DISK-01
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileMtimes } from "./file-mtimes";

const root = mkdtempSync(join(tmpdir(), "file-mtimes-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a file deleted between the folder walk and the stat is skipped, not fatal", () => {
  const kept = join(root, "kept.png");
  writeFileSync(kept, "x");
  expect(fileMtimes([join(root, "gone.png"), kept]).map((f) => f.id)).toEqual([kept]);
});
