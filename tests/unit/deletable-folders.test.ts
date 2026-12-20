/**
 * Entries of the «folders agents may delete» setting (card 047a51be).
 * @covers PERSON-SIG-10
 */
import { describe, expect, test } from "bun:test";
import { judgeDeletableFolder, normalizeDeletableFolders, widensDeletableFolders } from "../../server/lib/deletable-folders";

const facts = { home: "/home/u", worktreeRoot: "/home/u/.topics/worktrees" };

describe("judgeDeletableFolder", () => {
  test("accepts an absolute folder and drops the trailing slash", () => {
    expect(judgeDeletableFolder("/srv/offload/", facts)).toEqual({ folder: "/srv/offload" });
    expect(judgeDeletableFolder("/home/u/scratch", facts)).toEqual({ folder: "/home/u/scratch" });
  });
  test("refuses what would swallow too much", () => {
    expect(judgeDeletableFolder("/", facts)).toEqual({ refusal: "filesystem-root" });
    expect(judgeDeletableFolder("/home/u", facts)).toEqual({ refusal: "home" });
    expect(judgeDeletableFolder("/home", facts)).toEqual({ refusal: "contains-home" });
    expect(judgeDeletableFolder("/home/u/.topics/worktrees", { home: "/elsewhere", worktreeRoot: "/home/u/.topics/worktrees" })).toEqual({ refusal: "contains-worktree-root" });
    expect(judgeDeletableFolder("/home/u/.topics", { home: "/elsewhere", worktreeRoot: "/home/u/.topics/worktrees" })).toEqual({ refusal: "contains-worktree-root" });
  });
  test("refuses relative paths, traversal and shell syntax", () => {
    expect(judgeDeletableFolder("srv/offload", facts)).toEqual({ refusal: "relative" });
    expect(judgeDeletableFolder("~/x", facts)).toEqual({ refusal: "relative" });
    expect(judgeDeletableFolder("/srv/a/../..", facts)).toEqual({ refusal: "traversal" });
    expect(judgeDeletableFolder("/srv/a;b", facts)).toEqual({ refusal: "unsafe-chars" });
    expect(judgeDeletableFolder("/srv/a b", facts)).toEqual({ refusal: "unsafe-chars" });
  });
});

describe("normalizeDeletableFolders", () => {
  test("one refused entry refuses the whole value", () => {
    expect(normalizeDeletableFolders("/srv/a\n/", facts)).toBeNull();
    expect(normalizeDeletableFolders("/srv/a, /var/tmp/b", facts)).toBe("/srv/a\n/var/tmp/b");
    expect(normalizeDeletableFolders("  ", facts)).toBeNull();
  });
});

describe("widensDeletableFolders", () => {
  test("only a new folder widens", () => {
    expect(widensDeletableFolders(null, "/srv/a")).toBe(true);
    expect(widensDeletableFolders("/srv/a", "/srv/a\n/srv/b")).toBe(true);
    expect(widensDeletableFolders("/srv/a", "/srv/a/inner")).toBe(false);
    expect(widensDeletableFolders("/srv/a\n/srv/b", "/srv/a")).toBe(false);
    expect(widensDeletableFolders("/srv/a", null)).toBe(false);
  });
});
