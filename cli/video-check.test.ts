/**
 * @covers CLITRANS-01
 */
import { describe, expect, test } from "bun:test";
import { runVideoCheck } from "./video-check";

describe("topics video-check", () => {
  test("--help exits 0 without needing Python", () => {
    const r = runVideoCheck(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("usage: topics video-check");
  });

  test("an unreadable file is an error, not a clean pass", () => {
    expect(runVideoCheck(["/nonexistent.mp4"]).code).not.toBe(0);
  });
});
