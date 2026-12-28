/**
 * The KNOWN ratchet of the layout invariants: the list of known phone defects
 * only goes down.
 *
 * @covers LAYOUT-02
 */
import { describe, expect, test } from "bun:test";
import { lacksFocusRing, ratchet, type KnownDefect } from "./invariants";

const ANON = "button[] is 28x28, under 44x44";
const COPY = "button[Copia] is 53x24, under 44x44";
const known: KnownDefect[] = [
  { view: "chat", line: COPY, count: 1, card: "c1" },
  { view: "chat", line: ANON, count: 1, card: "c1" },
];

describe("KNOWN ratchet", () => {
  test("listed defects that fire as often as listed are neither new nor stale", () => {
    expect(ratchet("chat", [COPY, ANON], known)).toEqual({ fresh: [], stale: [] });
  });
  test("a defect not in the list is new", () => {
    expect(ratchet("chat", [COPY, ANON, "button[#] is 24x24, under 44x44"], known).fresh).toEqual(["button[#] is 24x24, under 44x44"]);
  });
  test("a second identical defect on the same screen is new: the list counts", () => {
    expect(ratchet("chat", [COPY, ANON, ANON], known).fresh).toEqual([ANON]);
  });
  test("a listed defect that no longer fires is stale, so the list only goes down", () => {
    expect(ratchet("chat", [ANON], known).stale).toEqual([COPY]);
  });
  test("an entry belongs to its screen only", () => {
    expect(ratchet("board", [COPY], known)).toEqual({ fresh: [COPY], stale: [] });
  });
});

describe("the one field with no focus ring", () => {
  test("the sole field of its dialog, declared so, is no defect", () => {
    expect(lacksFocusRing({ ring: false, declaredSole: true, dialogFields: 1 })).toBe(false);
  });
  test("declaring it does not excuse a field with company, or with no dialog", () => {
    expect(lacksFocusRing({ ring: false, declaredSole: true, dialogFields: 2 })).toBe(true);
    expect(lacksFocusRing({ ring: false, declaredSole: true, dialogFields: null })).toBe(true);
  });
  test("a field alone in its dialog still needs a ring unless it declares it", () => {
    expect(lacksFocusRing({ ring: false, declaredSole: false, dialogFields: 1 })).toBe(true);
  });
  test("a field with a ring is never a defect", () => {
    expect(lacksFocusRing({ ring: true, declaredSole: false, dialogFields: null })).toBe(false);
  });
});
