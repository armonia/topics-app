/**
 * A card held by an approval whose checks measured another commit says so once.  @covers KANBAN-15
 *
 * The sweep that calls the noter runs every few seconds while the card is
 * pending: the same pair of shas must not pile up a comment per tick.
 */
import { describe, expect, test } from "bun:test";
import { createStaleChecksNoter } from "./stale-checks-note";

describe("the stale checks note", () => {
  function noter() {
    const comments: Array<{ taskId: string; author: string; content: string; kind: "service" }> = [];
    return { comments, note: createStaleChecksNoter({ addComment: (c) => { comments.push(c); } }) };
  }

  test("two calls on the same pair leave ONE service comment with both 8-char shas", () => {
    const { comments, note } = noter();
    note("t1", "e298af8b1111", "391ec9a12222");
    note("t1", "e298af8b1111", "391ec9a12222");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.kind).toBe("service");
    expect(comments[0]!.content).toContain("`e298af8b`");
    expect(comments[0]!.content).toContain("`391ec9a1`");
    expect(comments[0]!.content).not.toContain("e298af8b1");
  });

  test("a new pair of shas is said again", () => {
    const { comments, note } = noter();
    note("t1", "aaaaaaaa1", "bbbbbbbb2");
    note("t1", "aaaaaaaa1", "cccccccc3");
    expect(comments).toHaveLength(2);
  });
});
