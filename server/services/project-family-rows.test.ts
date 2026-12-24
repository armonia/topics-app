/** @covers TOPIC-FOLDER-01 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board";
import { loadBoardFamilyLinks, loadOrphanedMembers } from "./project-family-rows";

const root = mkdtempSync(join(tmpdir(), "family-links-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("loadBoardFamilyLinks", () => {
  test("tells a project of its own from a linked worktree or a missing folder", () => {
    const folder = (name: string, gitFile?: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      if (gitFile) writeFileSync(join(dir, ".git"), gitFile);
      return dir;
    };
    const paths = {
      box: folder("box"),
      plain: folder("plain"),
      module: folder("module", "gitdir: ../box/.git/modules/module\n"),
      worktree: folder("worktree", "gitdir: /r/.git/worktrees/worktree\n"),
      gone: join(root, "gone"),
    };
    const db = new Database(":memory:");
    db.run("CREATE TABLE projects (id TEXT, name TEXT, path TEXT, archived INTEGER, parent_id TEXT, merge_mode TEXT)");
    for (const [id, path] of Object.entries(paths)) {
      db.run("INSERT INTO projects VALUES (?, ?, ?, 0, ?, 'accorpa')", [id, id, path, id === "box" ? null : "box"]);
    }
    const flags = Object.fromEntries(loadBoardFamilyLinks(db).map((l) => [l.rowId, l.linkedCheckout]));
    expect(flags).toEqual({ plain: false, module: false, worktree: true, gone: true });
    db.run("UPDATE projects SET archived = 1 WHERE id = 'box'");
    // The linked worktree and the missing folder are not projects of their own.
    expect(loadOrphanedMembers(db)).toEqual([paths.plain, paths.module].map(projectIdForPath));
    db.close();
  });
});
