// @covers CTX-START-02
import { describe, expect, test } from "bun:test";
import { jsonArrayAdd, jsonArrayRemove, jsonDelete, jsonSet, JsonShapeError } from "./json-text-edit";

describe("json-text-edit", () => {
  test("a compact array stays compact, the other values untouched", () => {
    const text = '{"a": "x\\"]}", "permissions": {"deny": ["A"]}, "z": [1,2]}';
    const out = jsonArrayAdd(text, ["permissions", "deny"], "B");
    expect(out).toBe('{"a": "x\\"]}", "permissions": {"deny": ["A", "B"]}, "z": [1,2]}');
    expect(jsonArrayRemove(out, ["permissions", "deny"], "B")).toBe(text);
  });

  test("the only item removed leaves an empty array; every copy goes", () => {
    expect(jsonArrayRemove('{"d": ["A"]}', ["d"], "A")).toBe('{"d": []}');
    expect(jsonArrayRemove('{"d": ["A", "B", "A"]}', ["d"], "A")).toBe('{"d": ["B"]}');
  });

  test("missing objects on the path are created in the document's indentation", () => {
    const text = '{\n\t"theme": "dark"\n}\n';
    expect(jsonArrayAdd(text, ["permissions", "deny"], "X")).toBe('{\n\t"theme": "dark",\n\t"permissions": {\n\t\t"deny": [\n\t\t\t"X"\n\t\t]\n\t}\n}\n');
    expect(jsonSet("{}", ["skillOverrides", "a"], "name-only")).toBe('{\n  "skillOverrides": {\n    "a": "name-only"\n  }\n}');
  });

  test("a middle member is removed with its separator; a repeated key is set where JSON.parse reads it", () => {
    const text = '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}';
    expect(jsonDelete(text, ["b"])).toBe('{\n  "a": 1,\n  "c": 3\n}');
    expect(jsonDelete(text, ["c"])).toBe('{\n  "a": 1,\n  "b": 2\n}');
    expect(JSON.parse(jsonSet('{"k": 1, "k": 2}', ["k"], 3))).toEqual({ k: 3 });
  });

  test("a path through something that is not an object, or a deny that is not an array, is refused", () => {
    expect(() => jsonSet('{"permissions": true}', ["permissions", "deny"], [])).toThrow(JsonShapeError);
    expect(() => jsonArrayAdd('{"permissions": {"deny": "X"}}', ["permissions", "deny"], "Y")).toThrow(JsonShapeError);
    expect(() => jsonSet("[]", ["a"], 1)).toThrow(JsonShapeError);
  });
});
