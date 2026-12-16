import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listTranscripts } from "../../server/usage/project-calls";

/**
 * @covers QUOTA-WALK-01
 */
// Card 63b071f3: a transcript far older than the window is not stat'ed on every run.
describe("listTranscripts old file cache", () => {
  test("an old file keeps its first mtime, a recent one is read fresh", () => {
    const root = mkdtempSync(join(tmpdir(), "lt-"));
    try {
      mkdirSync(join(root, "p"));
      const oldFile = join(root, "p", "old.jsonl");
      const newFile = join(root, "p", "new.jsonl");
      writeFileSync(oldFile, "{}\n"); writeFileSync(newFile, "{}\n");
      const longAgo = (Date.now() - 30 * 86_400_000) / 1000;
      utimesSync(oldFile, longAgo, longAgo);
      const first = listTranscripts(root);
      utimesSync(oldFile, longAgo + 5, longAgo + 5);
      const bump = (Date.now() + 60_000) / 1000;
      utimesSync(newFile, bump, bump);
      const second = listTranscripts(root);
      const at = (l: typeof first, n: string) => l.find((f) => f.path.endsWith(n))!.mtimeMs;
      expect(at(second, "old.jsonl")).toBe(at(first, "old.jsonl"));
      expect(at(second, "new.jsonl")).not.toBe(at(first, "new.jsonl"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
