/**
 * An added field is not a red against Bun; everything else still is.
 *
 * @covers RUSTSRV-01
 */
import { describe, expect, test } from "bun:test";
import { withoutAdditions, withoutRustOnly } from "./additions";

const want = { request: "GET /x", status: 200, headers: { "content-type": "application/json" }, body: { settings: { theme: "string" }, list: [{ id: 1 }] } };
const judge = (got: unknown, recorded: unknown = want, match: "value" | "shape" | "keys" = "shape") => {
  const added: string[] = [];
  return { same: Bun.deepEquals(withoutAdditions(got, recorded, match, added), recorded), added };
};

describe("a field Bun answers and the golden does not have", () => {
  test("nested, and inside a list: accepted and named", () => {
    const got = { ...want, body: { settings: { theme: "string", policy: "null" }, list: [{ id: 1, name: "a" }] } };
    expect(judge(got)).toEqual({ same: true, added: [".settings.policy", ".list[0].name"] });
  });
  test("in an answer recorded by its keys", () => {
    expect(judge({ ...want, body: ["a", "b", "c"] }, { ...want, body: ["a", "c"] }, "keys")).toEqual({ same: true, added: [".b"] });
  });
});

describe("everything else still fails", () => {
  const cases: [string, unknown, unknown?, ("value" | "keys")?][] = [
    ["a key gone", { ...want, body: { settings: {}, list: [{ id: 1 }] } }],
    ["a key renamed", { ...want, body: { settings: { colour: "string" }, list: [{ id: 1 }] } }],
    ["a value changed", { ...want, body: { settings: { theme: "number" }, list: [{ id: 1 }] } }],
    ["one more element in a list", { ...want, body: { settings: { theme: "string" }, list: [{ id: 1 }, { id: 2 }] } }],
    ["another status", { ...want, status: 201 }],
    ["a new header", { ...want, headers: { ...want.headers, "x-new": "1" } }],
    ["a key gone, recorded by its keys", { ...want, body: ["a"] }, { ...want, body: ["a", "c"] }, "keys"],
    ["one more string in a value", { ...want, body: ["a", "b"] }, { ...want, body: ["a"] }, "value"],
  ];
  for (const [name, got, recorded, match] of cases) test(name, () => expect(judge(got, recorded ?? want, match ?? "shape").same).toBe(false));
});

describe("a field only the Rust server computes", () => {
  test("is left out when the recording does not have it, by key and by the list of keys", () => {
    const got = { ...want, body: { ...want.body, waitsOn: { kind: "cards" }, list: [{ id: 1, blockers: [] }] } };
    expect(withoutRustOnly(got, want)).toEqual(want);
    expect(withoutRustOnly({ body: ["a", "waitsOn"] }, { body: ["a"] })).toEqual({ body: ["a"] });
  });
  test("any other added field stays, and a recorded one is compared", () => {
    const extra = { ...want, body: { ...want.body, other: 1 } };
    expect(withoutRustOnly(extra, want)).toEqual(extra);
    expect(withoutRustOnly({ body: { waitsOn: 2 } }, { body: { waitsOn: 1 } })).toEqual({ body: { waitsOn: 2 } });
  });
});
