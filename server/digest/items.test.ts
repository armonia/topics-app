/** @covers HOLD-41 */
import { describe, expect, test } from "bun:test";
import type { NeedsYouRow } from "../../shared/needs-you";
import { collectDigestItems, failingJobs, optionLabel, recommendedOption } from "./items";

const row = (over: Partial<NeedsYouRow>): NeedsYouRow => ({
  key: "task:c1", source: "card", title: "Ship it", reason: "question", class: null, due: null, since: 1000, link: null, taskId: "c1", ...over,
});

describe("digest items", () => {
  test("the marked option is the recommended one, else the named one, else the first", () => {
    expect(recommendedOption(["A", "B (recommended)"])).toBe("B (recommended)");
    expect(recommendedOption(["A", "B"], "b")).toBe("B");
    expect(recommendedOption(["A", "B"])).toBe("A");
    expect(recommendedOption([])).toBeNull();
    expect(optionLabel("Keep it (recommended)")).toBe("Keep it");
  });

  test("a card row carries its project, open question, options and ask id", () => {
    const [item] = collectDigestItems({
      rows: [row({})],
      cardOf: () => ({ projectId: "p1", group: "Alpha", question: { text: "Which?", options: ["One", "Two (recommended)"], askId: "q1" } }),
      jobs: [],
    });
    expect(item).toMatchObject({ key: "task:c1", group: "Alpha", question: "Which?", recommended: "Two (recommended)", projectId: "p1", askId: "q1" });
    expect(item!.signature).toHaveLength(10);
  });

  test("the signature changes with the question", () => {
    const of = (text: string) => collectDigestItems({ rows: [row({})], cardOf: () => ({ projectId: "p", group: "g", question: { text, options: ["x"], askId: "q" } }), jobs: [] })[0]!.signature;
    expect(of("Which?")).not.toBe(of("Which one?"));
  });

  test("chats and entries get their section, failing enabled jobs become automation items", () => {
    const items = collectDigestItems({
      rows: [row({ key: "topic:t1", source: "chat", taskId: null }), row({ key: "entry:e1", source: "entry", taskId: null })],
      cardOf: () => null,
      jobs: [
        { id: "j1", name: "Backup", enabled: true, lastRun: { status: "error" } },
        { id: "j2", name: "Off", enabled: false, lastRun: { status: "error" } },
        { id: "j3", name: "Fine", enabled: true, lastRun: { status: "ok" } },
        { id: "j4", name: "Slow", enabled: true, lastRun: { status: "timeout" } },
      ],
    });
    expect(items.map((i) => [i.key, i.group])).toEqual([["topic:t1", "Chat"], ["entry:e1", "In attesa"], ["job:j1", "Automazioni"], ["job:j4", "Automazioni"]]);
    expect(failingJobs([{ id: "x", name: "x", enabled: true, lastRun: { status: "failed_to_start" } }])).toHaveLength(1);
  });
});
