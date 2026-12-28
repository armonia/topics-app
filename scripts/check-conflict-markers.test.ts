/** A tracked file with conflict markers makes `gates:fast` fall.  @covers KANBAN-76 */
import { afterAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../tests/setup/bun-test-preload";
import { conflictMarkers } from "./check-conflict-markers";

const dir = mkdtempSync(join(tmpdir(), "markers-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("both markers at line start are found, outside Markdown and tracked files only", () => {
  const [open, close] = ["<".repeat(7), ">".repeat(7)];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: gitEnv() });
  git("init", "-q");
  writeFileSync(join(dir, "a.ts"), `/**\n${open} ours\n=======\n${close} theirs\n */\n`);
  writeFileSync(join(dir, "quoted.ts"), `const marker = "${open} ours";\n`);
  writeFileSync(join(dir, "notes.md"), `${open} ours\n`);
  git("add", ".");
  writeFileSync(join(dir, "untracked.ts"), `${open} ours\n`);
  expect(conflictMarkers(dir)).toEqual([`a.ts:2:${open} ours`, `a.ts:4:${close} theirs`]);
});

test("gates:fast runs it", () => {
  const { scripts } = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8"));
  expect(scripts["gates:fast"]).toContain("bun run check:conflict-markers &&");
  expect(scripts["check:conflict-markers"]).toBe("bun run scripts/check-conflict-markers.ts");
});
