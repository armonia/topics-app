/**
 * @covers COMPOSER-BAR-01
 * The effort chip falls back to "auto" instead of disappearing (card 067a1f5b).
 */
import { describe, expect, test } from "bun:test";
import { effortBadgeLabel } from "../../client/src/lib/effortBadgeLabel";
import LIVE_IT from "../../client/src/lib/i18n-live-it"; // the words of the effort travel with the field of the chat

const tr = (key: string) => (LIVE_IT as Record<string, string>)[key] ?? key;

describe("effortBadgeLabel", () => {
  test("shows the tier when one is known", () => {
    expect(effortBadgeLabel("high", tr)).toBe("Alto");
    expect(effortBadgeLabel("xhigh", tr)).toBe("Molto alto");
  });
  test("falls back to auto when no tier is known (provider Automatic)", () => {
    expect(effortBadgeLabel(null, tr)).toBe("Auto");
    expect(effortBadgeLabel(undefined, tr)).toBe("Auto");
    expect(effortBadgeLabel("", tr)).toBe("Auto");
  });
});
