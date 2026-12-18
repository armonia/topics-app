/**
 * @covers HOLD-30
 */
import { describe, expect, test } from "bun:test";
import { ASK_CLASSES, PERSON_ASK_CLASSES, askClassNeedsPerson, askClassRefusal, parseAskClass, parseReservedAskClasses } from "./ask-class";

describe("ask class", () => {
  test("a class is read case-insensitively and anything else is none", () => {
    expect(parseAskClass("Money")).toBe("money");
    expect(parseAskClass(" system ")).toBe("system");
    expect(parseAskClass("whatever")).toBeNull();
    expect(parseAskClass("")).toBeNull();
    expect(parseAskClass(3)).toBeNull();
    expect(parseAskClass(undefined)).toBeNull();
  });

  test("a person class is a person's, technical is not, and system leaves the words to decide", () => {
    for (const c of PERSON_ASK_CLASSES) expect(askClassNeedsPerson(c)).toBe(true);
    expect(askClassNeedsPerson("technical")).toBe(false);
    expect(askClassNeedsPerson("system")).toBeNull();
    const classes: readonly string[] = ASK_CLASSES;
    expect(classes.length).toBe(PERSON_ASK_CLASSES.length + 2);
  });

  test("the reserved list drops unknown names and duplicates, from a JSON string or an array", () => {
    expect(parseReservedAskClasses('["money","nope","money","public"]')).toEqual(["money", "public"]);
    expect(parseReservedAskClasses(["system", 4])).toEqual(["system"]);
    expect(parseReservedAskClasses("not json")).toEqual([]);
    expect(parseReservedAskClasses(null)).toEqual([]);
  });

  test("with no reserved class an ask needs none", () => {
    expect(askClassRefusal("Which one?", undefined, [])).toBeNull();
  });

  test("with reserved classes an ask without a valid class is refused, one with a class or without a question passes", () => {
    expect(askClassRefusal("Which one?", undefined, ["money"])).toContain("human_ask_class");
    expect(askClassRefusal("Which one?", "nope", ["money"])).toContain("human_ask_class");
    expect(askClassRefusal("Which one?", "technical", ["money"])).toBeNull();
    expect(askClassRefusal("   ", undefined, ["money"])).toBeNull();
    expect(askClassRefusal(undefined, undefined, ["money"])).toBeNull();
  });
});
