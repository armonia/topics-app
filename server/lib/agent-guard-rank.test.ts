/** @covers PERSON-SIG-08 */
import { describe, expect, test } from "bun:test";
import { claudeModeLoosens } from "./agent-guard-rank";

describe("claudeModeLoosens", () => {
  test("an unknown mode counts as the loosest", () => {
    expect(claudeModeLoosens("bypassPermissions", "made-up-mode")).toBe(true);
    expect(claudeModeLoosens("plan", "made-up-mode")).toBe(true);
  });
  test("one step looser loosens, equal and stricter do not", () => {
    expect(claudeModeLoosens("default", "acceptEdits")).toBe(true);
    expect(claudeModeLoosens("acceptEdits", "acceptEdits")).toBe(false);
    expect(claudeModeLoosens("bypassPermissions", "plan")).toBe(false);
  });
});
