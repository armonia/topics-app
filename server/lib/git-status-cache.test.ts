/**
 * What a project's tab may read without starting anything.
 *
 * @covers LAYOUT-TABS-02
 */
import { expect, test } from "bun:test";
import { knownGitStatuses, setGitStatusFileWatcher, setGitStatusWatcher, writeGitStatusCache, type GitStatusResult } from "./git-status-cache";

const status: GitStatusResult = { branch: "main", lastCommit: { hash: "a", message: "m", author: "x", ago: "now" }, files: [{ path: "note.md", status: " M" }], ahead: 0, behind: 0 };

test("only repositories under both watchers are known, however old the entry", () => {
  const long_ago = () => -3_600_000;
  writeGitStatusCache("/srv/known", status, long_ago);
  writeGitStatusCache("/srv/half", status, long_ago);
  setGitStatusWatcher("/srv/known", true);
  setGitStatusFileWatcher("/srv/known", true);
  setGitStatusWatcher("/srv/half", true);
  expect(knownGitStatuses()).toEqual({ "/srv/known": status });

  setGitStatusWatcher("/srv/known", false);
  expect(knownGitStatuses()).toEqual({});
  setGitStatusFileWatcher("/srv/known", false);
  setGitStatusWatcher("/srv/half", false);
});
