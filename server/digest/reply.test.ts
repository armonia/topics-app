/** @covers HOLD-42 */
import { describe, expect, test } from "bun:test";
import { parseReply } from "./reply";
import type { DigestEntry } from "./state";

const entry = (n: string, over: Partial<DigestEntry> = {}): DigestEntry => ({
  n, key: `task:${n}`, group: "Alpha", title: `Item ${n}`, kind: "decision", source: "card", signature: "s",
  options: ["Land it (recommended)", "Wait for CI"], recommended: "Land it (recommended)", taskId: n, projectId: "p", askId: "q", ...over,
});
const map = [entry("1.1"), entry("1.2", { options: ["Short", "Long"], recommended: "Short" }), entry("2.1", { kind: "queued", options: [], recommended: null })];

describe("parse a digest reply", () => {
  test("ok, yes and the Italian forms take every recommended decision", () => {
    for (const said of ["ok", "OK!", "yes", "sì", "va bene"]) { // allow-italian: reply keywords under test
      const r = parseReply(said, map);
      expect(r).toEqual({ ok: true, answers: [{ n: "1.1", kind: "option", option: "Land it (recommended)" }, { n: "1.2", kind: "option", option: "Short" }] });
    }
  });

  test("ok but / ok ma / ok, with exceptions", () => {
    for (const said of ["ok but 1.2 no", "ok ma 1.2 no", "ok, 1.2 no"]) { // allow-italian: reply keywords under test
      const r = parseReply(said, map);
      expect(r).toEqual({ ok: true, answers: [{ n: "1.1", kind: "option", option: "Land it (recommended)" }, { n: "1.2", kind: "no", reason: "" }] });
    }
  });

  test("a list: ok, no with a reason, option number, word, free note, bare number", () => {
    const r = parseReply("1.1 2, 1.2 no: too long; 2.1 call them tomorrow\n1.2", map);
    expect(r.ok).toBe(false);
    const fine = parseReply("1.1 2, 1.2 no: too long, really; 2.1 call them tomorrow", map);
    expect(fine).toEqual({ ok: true, answers: [
      { n: "1.1", kind: "option", option: "Wait for CI" },
      { n: "1.2", kind: "no", reason: "too long, really" },
      { n: "2.1", kind: "note", text: "call them tomorrow" },
    ] });
    expect(parseReply("1.2 long 1.1 ok", map)).toEqual({ ok: true, answers: [{ n: "1.2", kind: "option", option: "Long" }, { n: "1.1", kind: "option", option: "Land it (recommended)" }] });
    expect(parseReply("2.1", map)).toEqual({ ok: true, answers: [{ n: "2.1", kind: "show" }] });
  });

  test("unknown numbers, out of range options and ambiguous words are named, never guessed", () => {
    expect(parseReply("9.9 ok", map)).toEqual({ ok: false, reason: "There is no 9.9 in the last digest." });
    expect(parseReply("1.1 5", map)).toMatchObject({ ok: false, reason: expect.stringContaining("no option 5") });
    expect(parseReply("1.2 o", map)).toMatchObject({ ok: false, reason: expect.stringContaining("matches 2 options") });
    expect(parseReply("2.1 ok", map)).toMatchObject({ ok: false, reason: expect.stringContaining("no recommended") });
  });

  test("anything outside the closed forms is refused", () => {
    for (const said of ["", "please land everything", "maybe 1.1", "ok sure"]) expect(parseReply(said, map).ok).toBe(false);
  });
});
