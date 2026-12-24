/**
 * @covers CHAT-MYPROMPTS-01
 * @covers CHAT-MYPROMPTS-03
 */
import { describe, expect, it } from "bun:test";
import { bandAt, bandPrompts, excerptMemo, mergePrompts, RAIL_MAX_TICKS, railBands, railPitch, PROMPT_EXCERPT_CHARS, promptExcerpt, promptText, type PromptEntry } from "./prompt-index";

const entry = (n: number, id = `s${n}`): PromptEntry => ({ id, n, at: n, text: `t${n}` });

describe("promptExcerpt", () => {
  it("is one line, without what the composer wrapped around it", () => {
    expect(promptExcerpt("[Attached file: /tmp/a.png]\nguarda\n\n  qui")).toBe("guarda qui");
    expect(promptExcerpt("> quoted\n> twice\n\nil resto")).toBe("il resto");
  });
  it("never exceeds the cap", () => {
    expect(promptExcerpt("x".repeat(500))).toHaveLength(PROMPT_EXCERPT_CHARS);
  });
  it("a prompt of attachments alone says their names", () => {
    expect(promptText("[Attached file: /tmp/up/a.png]\n[Attached file: /tmp/up/b.pdf]")).toBe("a.png, b.pdf");
  });
});

describe("excerptMemo", () => {
  it("one more message in a chat of 500 costs one excerpt", () => {
    let calls = 0;
    const excerpt = excerptMemo((c) => { calls++; return promptExcerpt(c); });
    const chat = Array.from({ length: 500 }, (_, i) => ({ id: `u${i}`, content: `question ${i}` }));
    for (const m of chat) excerpt(m.id, m.content);
    expect(calls).toBe(500);
    for (const m of [...chat, { id: "u500", content: "one more" }]) excerpt(m.id, m.content);
    expect(calls).toBe(501);
  });
  it("an edited prompt is read again", () => {
    const excerpt = excerptMemo();
    expect(excerpt("u1", "before")).toBe("before");
    expect(excerpt("u1", "after")).toBe("after");
  });
});

describe("mergePrompts", () => {
  it("the loaded rows are the tail, the server's list what is above them", () => {
    const got = mergePrompts([entry(1), entry(2), entry(3, "dead-branch")], [entry(3, "u3"), entry(4, "just-sent")]);
    expect(got.map((p) => p.id)).toEqual(["s1", "s2", "u3", "just-sent"]);
  });
  it("the prompts above are counted before anybody names them", () => {
    expect(mergePrompts([], [entry(3)]).map((p) => [p.n, p.id])).toEqual([[1, ""], [2, ""], [3, "s3"]]);
  });
  it("with nothing loaded it is the server's", () => {
    expect(mergePrompts([entry(1)], []).map((p) => p.n)).toEqual([1]);
  });
});

describe("the rail's ticks", () => {
  it("one per prompt while they fit, never more than the cap", () => {
    expect([0, 10, 200, 5000].map((n) => railBands(n, 700))).toEqual([0, 10, RAIL_MAX_TICKS, RAIL_MAX_TICKS]);
    // A low pane has room for fewer.
    expect(railBands(200, 160)).toBe(20);
  });
  it("ten ticks stay together", () => {
    expect(railPitch(10, 700)).toBe(12);
    expect(railPitch(0, 700)).toBe(0);
  });
  it("every prompt is in one tick, and the ticks are even", () => {
    for (const count of [1, 10, 61, 200, 640, 5000]) {
      const bands = railBands(count, 700);
      let next = 0;
      const sizes = new Set<number>();
      for (let b = 0; b < bands; b++) {
        const [first, last] = bandPrompts(b, count, bands);
        expect(first).toBe(next);
        for (let p = first; p <= last; p++) expect(bandAt(p, count, bands)).toBe(b);
        sizes.add(last - first + 1);
        next = last + 1;
      }
      expect(next).toBe(count);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
  });
});
