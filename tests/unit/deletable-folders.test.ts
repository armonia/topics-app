/**
 * Entries of the «folders agents may delete» setting (card 047a51be).
 * @covers PERSON-SIG-10
 */
import { describe, expect, test } from "bun:test";
import { judgeErasableFolder, normalizeErasableFolders, widensErasableFolders } from "../../server/lib/deletable-folders";

const facts = { home: "/home/u", worktreeRoot: "/home/u/.topics/worktrees" };

describe("judgeErasableFolder", () => {
  test("accepts an absolute folder and drops the trailing slash", () => {
    expect(judgeErasableFolder("/srv/offload/", facts)).toEqual({ folder: "/srv/offload" });
    expect(judgeErasableFolder("/home/u/scratch", facts)).toEqual({ folder: "/home/u/scratch" });
  });
  test("refuses what would swallow too much", () => {
    expect(judgeErasableFolder("/", facts)).toEqual({ refusal: "filesystem-root" });
    expect(judgeErasableFolder("/home/u", facts)).toEqual({ refusal: "home" });
    expect(judgeErasableFolder("/home", facts)).toEqual({ refusal: "contains-home" });
    expect(judgeErasableFolder("/home/u/.topics/worktrees", { home: "/elsewhere", worktreeRoot: "/home/u/.topics/worktrees" })).toEqual({ refusal: "contains-worktree-root" });
    expect(judgeErasableFolder("/home/u/.topics", { home: "/elsewhere", worktreeRoot: "/home/u/.topics/worktrees" })).toEqual({ refusal: "contains-worktree-root" });
  });
  test("refuses relative paths, traversal and shell syntax", () => {
    expect(judgeErasableFolder("srv/offload", facts)).toEqual({ refusal: "relative" });
    expect(judgeErasableFolder("~/x", facts)).toEqual({ refusal: "relative" });
    expect(judgeErasableFolder("/srv/a/../..", facts)).toEqual({ refusal: "traversal" });
    expect(judgeErasableFolder("/srv/a;b", facts)).toEqual({ refusal: "unsafe-chars" });
    expect(judgeErasableFolder("/srv/a b", facts)).toEqual({ refusal: "unsafe-chars" });
  });
});

describe("normalizeErasableFolders", () => {
  test("one refused entry refuses the whole value", () => {
    expect(normalizeErasableFolders("/srv/a\n/", facts)).toBeNull();
    expect(normalizeErasableFolders("/srv/a, /var/tmp/b", facts)).toBe("/srv/a\n/var/tmp/b");
    expect(normalizeErasableFolders("  ", facts)).toBeNull();
  });
});

describe("widensErasableFolders", () => {
  test("only a new folder widens", () => {
    expect(widensErasableFolders(null, "/srv/a")).toBe(true);
    expect(widensErasableFolders("/srv/a", "/srv/a\n/srv/b")).toBe(true);
    expect(widensErasableFolders("/srv/a", "/srv/a/inner")).toBe(false);
    expect(widensErasableFolders("/srv/a\n/srv/b", "/srv/a")).toBe(false);
    expect(widensErasableFolders("/srv/a", null)).toBe(false);
  });
});
