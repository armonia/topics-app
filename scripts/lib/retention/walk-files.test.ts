/**
 * @covers SYSTEM-DISK-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkFiles } from "./walk-files";

const made: string[] = [];
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "walk-files-"));
  made.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("walkFiles", () => {
  test("lists the files of every level", () => {
    const dir = folder();
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(join(dir, "one.jsonl"), "1");
    writeFileSync(join(dir, "a", "b", "two.jsonl"), "2");
    expect(walkFiles(dir).sort()).toEqual([join(dir, "a", "b", "two.jsonl"), join(dir, "one.jsonl")]);
  });

  test("a link to a folder or to a file outside is not entered", () => {
    const dir = folder();
    const outside = folder();
    writeFileSync(join(outside, "original.png"), "x");
    symlinkSync(outside, join(dir, "archived"));
    symlinkSync(join(outside, "original.png"), join(dir, "original.png"));
    writeFileSync(join(dir, "own.png"), "y");
    expect(walkFiles(dir)).toEqual([join(dir, "own.png")]);
  });

  test("a missing folder has no files", () => {
    expect(walkFiles(join(folder(), "gone"))).toEqual([]);
  });
});
