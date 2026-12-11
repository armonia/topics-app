/**
 * The KNOWN ratchet of the layout invariants: the list of known phone defects
 * only goes down.
 *
 * @covers LAYOUT-02
 */
import { describe, expect, test } from "bun:test";
import { ratchet, type KnownDefect } from "./invariants";

const known: KnownDefect[] = [{ view: "chat", line: "button[Copia] is 53x24, under 44x44", card: "c1" }];

describe("KNOWN ratchet", () => {
  test("a listed defect that fires is neither new nor stale", () => {
    expect(ratchet("chat", ["button[Copia] is 53x24, under 44x44"], known)).toEqual({ fresh: [], stale: [] });
  });
  test("a defect not in the list is new", () => {
    expect(ratchet("chat", ["button[Copia] is 53x24, under 44x44", "button[#] is 24x24, under 44x44"], known).fresh).toEqual(["button[#] is 24x24, under 44x44"]);
  });
  test("a listed defect that no longer fires is stale, so the list only goes down", () => {
    expect(ratchet("chat", [], known).stale).toEqual(["button[Copia] is 53x24, under 44x44"]);
  });
  test("an entry belongs to its screen only", () => {
    expect(ratchet("board", ["button[Copia] is 53x24, under 44x44"], known)).toEqual({ fresh: ["button[Copia] is 53x24, under 44x44"], stale: [] });
  });
});
