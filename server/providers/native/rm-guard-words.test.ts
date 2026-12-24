/**
 * @covers RT-07
 *
 * The rm guard's reading of one word: what it resolves, what it leaves unknown,
 * and how much of a partly known name it keeps.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { homedir } from "os";
import { parse, type Command, type Word } from "unbash";
import { envValue, literalWord, mentionsRm, partialWord, plainParameter, wordValues, type ShellState } from "./rm-guard-words";

const KEYS = ["HOME", "TMPDIR", "TMP", "EDITOR"] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: "/home/agent", TMPDIR: "/tmp/agent", TMP: "relative/tmp", EDITOR: "/usr/bin/vi" });
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function state(over: Partial<ShellState> = {}): ShellState {
  return { cwd: "/work/p", envTainted: false, source: "", root: "", arrays: 0, stdin: [], fed: { count: 0 }, redirectAt: null, moves: [], ...over };
}

/** The first argument of `x <text>`, as the parser hands it to the guard. */
function word(text: string): Word {
  const command = parse(`x ${text}`).commands[0]!.command as Command;
  return command.suffix[0]!;
}

const literal = (text: string, over?: Partial<ShellState>) => literalWord(word(text), state(over));
const partial = (text: string) => partialWord(word(text), state());

describe("the variables a target may start with", () => {
  test("HOME, TMPDIR and TMP, only when absolute and never reassigned", () => {
    expect(envValue("HOME", state())).toBe("/home/agent");
    expect(envValue("TMPDIR", state())).toBe("/tmp/agent");
    expect(envValue("TMP", state())).toBeNull();
    expect(envValue("EDITOR", state())).toBeNull();
    expect(envValue("HOME", state({ envTainted: true }))).toBeNull();
  });

  test("HOME falls back to the account's home, TMPDIR to nothing", () => {
    delete process.env.HOME;
    delete process.env.TMPDIR;
    expect(envValue("HOME", state())).toBe(homedir());
    expect(envValue("TMPDIR", state())).toBeNull();
  });

  test("rm is a whole word of the command", () => {
    expect(mentionsRm(state({ root: "ls && rm x" }))).toBe(true);
    expect(mentionsRm(state({ root: "npm run format" }))).toBe(false);
  });
});

describe("a parameter with nothing done to it", () => {
  const name = (text: string) => plainParameter(word(text).parts![0]!);

  test("both spellings give the name", () => {
    expect(name("$HOME")).toBe("HOME");
    expect(name("${HOME}")).toBe("HOME");
  });

  test.each(["${HOME:-/x}", "${HOME[0]}", "${!HOME}", "${#HOME}", "${HOME:1}", "${HOME/a/b}", "$(pwd)", "'HOME'"])("%s is not one", (text) => {
    expect(name(text)).toBeNull();
  });
});

describe("the value of a whole word", () => {
  test.each([
    ["plain", "plain"],
    ["'a *b'", "a *b"],
    ["$'a\\tb'", "a\tb"],
    ['"a $HOME"', null],
    ['"$HOME/x"', "/home/agent/x"],
    ['"a-$$"', "a-1"],
    ['"$$"', null],
    ["a-$$", "a-1"],
    ["$$", null],
    ["$HOME/x", "/home/agent/x"],
    ["x/$HOME", null],
    ["x$EDITOR", null],
    ["$(pwd)/x", null],
    ['"$(pwd)"', null],
    ["~", "/home/agent"],
    ["~/x", "/home/agent/x"],
    ["~other/x", null],
    ["a~/x", null],
    ["'~/x'", "~/x"],
    ["a*", null],
    ["a?", null],
    ["a[1]", null],
  ] as [string, string | null][])("%s", (text, value) => {
    expect(literal(text)).toBe(value);
  });

  test("a tilde past the first part stays unread", () => {
    expect(literal("'x'~/y")).not.toBe("x/home/agent/y");
  });

  test("an unquoted value that would split or expand is not one path", () => {
    for (const home of ["/home/a b", "/home/a*", "/home/a?", "/home/a[1]"]) {
      process.env.HOME = home;
      expect(literal("$HOME/x")).toBeNull();
      expect(literal('"$HOME/x"')).toBe(`${home}/x`);
    }
  });

  test("a plain brace list gives one value each, only when asked for", () => {
    const values = (text: string) => wordValues(word(text), state(), true);
    expect(values("/tmp/x-{a,b}")).toEqual(["/tmp/x-a", "/tmp/x-b"]);
    expect(values("{ab,cd}/y")).toEqual(["ab/y", "cd/y"]);
    expect(values("p{,bak}")).toEqual(["p", "pbak"]);
    expect(values("p{a.b,c+d,e-f}")).toEqual(["pa.b", "pc+d", "pe-f"]);
    for (const text of ["{1..3}", "{a..c}", "{a/b,c}", "{-a,b}", "{a,-b}", "{a,b..c}"]) expect(values(text)).toBeNull();
    expect(wordValues(word("/tmp/x-{a,b}"), state(), false)).toBeNull();
  });
});

describe("a name only partly known", () => {
  test.each([
    ["/tmp/b-$ID", "/tmp/b-*"],
    ["/tmp/b-$ID/more", "/tmp/b-*"],
    ["/tmp/$ID", "/tmp/*"],
    ["src/*", "src/*"],
    ["src/pre*.log", "src/pre*"],
    ["src/pre?", "src/pre*"],
    ["src/[ab]", "src/*"],
    ["pre*", "./pre*"],
    ["/pre*", "/pre*"],
    ["$HOME/b-*", "/home/agent/b-*"],
    ['"$HOME/b-$ID"', "/home/agent/b-*"],
    ["/tmp/a$(date)", "/tmp/a*"],
    ["/tmp/a$A..$B", "/tmp/a*"],
    ["/tmp/a$(cat ../x)", "/tmp/a*"],
  ])("%s", (text, value) => {
    expect(partial(text)).toBe(value);
  });

  test.each(["$ID", "$ID/x", "$(pwd)/x", "~other*", "/tmp/$ID/../x", "/tmp/*/..", "/tmp/a$ID/.."])("%s cannot be placed", (text) => {
    expect(partial(text)).toBeNull();
  });
});
