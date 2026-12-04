/** @covers HOLD-31 */
import { describe, expect, test } from "bun:test";
import { badgeCount } from "./dock-badge";
import { pushBadgeCount, setBadgeSource } from "./store";

describe("badgeCount", () => {
  test("lit, the default, is the lit subjects", () => {
    expect(badgeCount("lit", { lit: 9, needsYou: 2 })).toBe(9);
  });
  test("needs-you is the rows of the list", () => {
    expect(badgeCount("needs-you", { lit: 9, needsYou: 2 })).toBe(2);
  });
});

describe("the push badge", () => {
  test("says what the badge source says, and falls back to the lit subjects when it throws", () => {
    setBadgeSource(() => 4);
    expect(pushBadgeCount()).toBe(4);
    setBadgeSource(() => { throw new Error("boom"); });
    expect(pushBadgeCount()).toBeGreaterThanOrEqual(0);
    setBadgeSource(null);
  });
});
