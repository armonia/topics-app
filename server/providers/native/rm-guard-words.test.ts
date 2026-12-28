/**
 * The value the guard reads in one word, against what the shell gives it. A word
 * it cannot read is `null`, never a guess.
 * @covers RT-07, RT-12
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { parse, type Command, type Word } from "unbash";
import { envValue, literalWord, mentionsRm, partialWord, plainParameter, wordValues, type ShellState } from "./rm-guard-words";

const state = (over: Partial<ShellState> = {}) => ({ envTainted: false, root: "", ...over }) as ShellState;
const word = (text: string): Word => (parse(`x ${text}`).commands[0]!.command as Command).suffix[0]!;
/** `unbash` leaves the parts out of a word that is one literal: here they are written. */
const written = (value: string): Word => ({ ...word("a"), text: value, value, parts: [{ type: "Literal", value, text: value }] });

const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TMP: process.env.TMP };
const put = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
beforeEach(() => { put("HOME", "/home/u"); put("TMPDIR", "/tmp/t"); put("TMP", undefined); });
afterEach(() => { for (const [name, value] of Object.entries(saved)) put(name, value); });

describe("the variables a target may start with", () => {
  test("HOME, TMPDIR and TMP, when absolute and untouched by the command", () => {
    expect(envValue("HOME", state())).toBe("/home/u");
    expect(envValue("TMPDIR", state())).toBe("/tmp/t");
    expect(envValue("TMP", state())).toBeNull();
    put("TMP", "tmp");
    expect(envValue("TMP", state())).toBeNull();
    expect(envValue("PATH", state())).toBeNull();
    expect(envValue("HOME", state({ envTainted: true }))).toBeNull();
  });
  test("an unset HOME is the one of the account", () => {
    put("HOME", undefined);
    expect(envValue("HOME", state())).toBe(homedir());
  });
});

test("rm is looked for as a word", () => {
  expect(mentionsRm(state({ root: "echo x; rm a" }))).toBe(true);
  expect(mentionsRm(state({ root: "echo farm rmdir" }))).toBe(false);
});

test("only a plain parameter has a name", () => {
  const name = (text: string) => plainParameter(word(text).parts![0]!);
  expect(name("$HOME")).toBe("HOME");
  expect(name("${HOME}")).toBe("HOME");
  for (const text of ["${HOME:-x}", "${HOME[0]}", "${!HOME}", "${#HOME}", "${HOME:1}", "${HOME/a/b}", "$(ls)", "{a,b}"]) expect({ text, name: name(text) }).toEqual({ text, name: null });
});

describe("a literal word", () => {
  const values: Array<[string, string | null]> = [
    ["src/a", "src/a"], ["'a b'", "a b"], ["$'a\\tb'", "a\tb"], ["\"a b\"", "a b"], ["a\"b\"'c'", "abc"],
    ["~", "/home/u"], ["~/x", "/home/u/x"], ["~root/x", null], ["a~", null], ["~+", null], ["'~'", "~"],
    ["$HOME/x", "/home/u/x"], ["\"$HOME/x\"", "/home/u/x"], ["\"${TMPDIR}\"/x", "/tmp/t/x"], ["$TMP/x", null],
    ["a$HOME", null], ["\"a$HOME\"", null], ["a\"$HOME\"", null], ["$X", null], ["\"$X\"", null], ["$(ls)", null],
    ["a-$$", "a-1"], ["\"a-$$\"", "a-1"], ["$$", null],
    ["*", null], ["a?", null], ["[ab]", null], ["'*'", "*"], ["{a,b}", null],
  ];
  for (const [text, value] of values) test(`${text} is ${value === null ? "not known" : value}`, () => {
    expect(literalWord(word(text), state())).toBe(value);
  });
  test("a value that would split or expand is not known, unless quoted", () => {
    for (const home of ["/home/a b", "/home/*", "/home/a?", "/home/[a]"]) {
      put("HOME", home);
      expect(literalWord(word("$HOME/x"), state())).toBeNull();
      expect(literalWord(word("\"$HOME\"/x"), state())).toBe(`${home}/x`);
    }
  });
  test("a home the command changed is not known", () => {
    expect(literalWord(word("~/x"), state({ envTainted: true }))).toBeNull();
  });
  test("a word given with its parts reads the same", () => {
    expect(literalWord(written("a"), state())).toBe("a");
    expect(literalWord(written("a*"), state())).toBeNull();
  });
});

describe("braces", () => {
  const values: Array<[string, string[] | null]> = [
    ["/tmp/{a,b}", ["/tmp/a", "/tmp/b"]], ["{a,b}{c,d}", ["ac", "ad", "bc", "bd"]], ["x{a,}y", ["xay", "xy"]], ["{,a.b-c+}", ["", "a.b-c+"]],
    ["{ab,cd,ef}", ["ab", "cd", "ef"]], ["{+a,1}", ["+a", "1"]],
    ["{1..3}", null], ["{a..b,c}", null], ["{a,..}", null], ["{a,{b,c}}", null], ["{-r,a}", null], ["{.,a}", null], ["{a/b,c}", null], ["{$X,a}", null], ["{a,b/c}", null],
  ];
  for (const [text, value] of values) test(`${text} is ${value === null ? "not known" : value.join(" ")}`, () => {
    expect(wordValues(word(text), state(), true)).toEqual(value);
    expect(wordValues(word(text), state(), false)).toBeNull();
  });
});

describe("a word known in part", () => {
  const values: Array<[string, string | null]> = [
    ["/tmp/b-$ID", "/tmp/b-*"], ["/tmp/$ID/c", "/tmp/*"], ["src/*", "src/*"], ["src/a*b", "src/a*"], ["a?", "./a*"], ["*", "./*"], ["/a[bc]", "/a*"], ["/$X", "/*"],
    ["\"/tmp/$X\"", "/tmp/*"], ["/tmp/a\"b$X\"", "/tmp/ab*"], ["$HOME/a$X", "/home/u/a*"], ["$X", null], ["$X/a", null], ["\"$X\"", null], ["~root/*", null],
    // A `..` written after the unknown part climbs; one before it is part of the folder, one inside a name is not one.
    ["/tmp/$X/../b", null], ["/tmp/*/..", null], ["/tmp/$X/..b", "/tmp/*"], ["/tmp/$X..", "/tmp/*"], ["../a$X", "../a*"], ["/tmp/a$X'/../b'", null], ["/tmp/$A..$B", "/tmp/*"], ["/tmp/$(ls ..)/a", "/tmp/*"],
  ];
  for (const [text, value] of values) test(`${text} is ${value ?? "not known"}`, () => {
    expect(partialWord(word(text), state())).toBe(value);
  });
  test("a word given with its parts reads the same", () => {
    expect(partialWord(written("src/a*"), state())).toBe("src/a*");
    expect(partialWord({ ...written("src/a"), parts: undefined }, state())).toBe("src/a*");
  });
});
