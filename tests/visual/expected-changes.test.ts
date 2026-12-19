/**
 * A regeneration may only rewrite the screens a PR declared.
 *
 * @covers LAYOUT-44
 */
import { describe, expect, test } from "bun:test";
import { classify, parseExpected } from "../../scripts/visual-expected";

describe("expected-changes", () => {
  test("a diff outside the list does not regenerate and leaves the baseline alone", () => {
    const v = classify(["visual-phone/board.png", "visual-phone/chat.png"], ["visual-phone/board.png"]);
    expect(v.regenerate).toBe(false);
    expect(v.outside).toEqual(["visual-phone/chat.png"]);
  });
  test("only declared screens regenerate", () => {
    const v = classify(["visual-phone/board.png"], parseExpected("# why\nvisual-phone/board.png # moved\n"));
    expect(v).toEqual({ allowed: ["visual-phone/board.png"], outside: [], regenerate: true });
  });
  test("an empty list never regenerates", () => {
    expect(classify(["visual-phone/board.png"], parseExpected("# nothing\n")).regenerate).toBe(false);
  });
});
