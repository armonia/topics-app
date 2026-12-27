/**
 * A baseline may only move for a screen somebody declared.
 *
 * @covers LAYOUT-44
 */
import { describe, expect, test } from "bun:test";
import { classify, parseExpected } from "../../scripts/visual-expected";

describe("expected-changes", () => {
  test("a screen outside the declarations is reported", () => {
    const v = classify(["visual-phone/board.png", "visual-phone/chat.png"], ["visual-phone/board.png"]);
    expect(v).toEqual({ allowed: ["visual-phone/board.png"], outside: ["visual-phone/chat.png"] });
  });
  test("only declared screens: nothing outside", () => {
    const v = classify(["visual-phone/board.png"], parseExpected("# why\nvisual-phone/board.png # moved\n"));
    expect(v).toEqual({ allowed: ["visual-phone/board.png"], outside: [] });
  });
  test("an empty declaration covers nothing", () => {
    expect(classify(["visual-phone/board.png"], parseExpected("# nothing\n")).outside).toEqual(["visual-phone/board.png"]);
  });
});
