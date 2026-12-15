/** @covers HOLD-41 */
import { describe, expect, test } from "bun:test";
import type { DigestItem } from "./items";
import { assignNumbers, renderDigest, REPLY_HINT } from "./render";

const item = (over: Partial<DigestItem>): DigestItem => ({
  key: "task:c1", source: "card", group: "Alpha", title: "Ship the release", question: "Land it now?", options: ["Land it (recommended)", "Wait for CI"],
  recommended: "Land it (recommended)", signature: "sig1", since: 1, due: null, taskId: "c1", projectId: "p1", askId: "q1", ...over,
});

const at = new Date("2026-12-09T14:00:00Z");
const opts = { now: at, tz: "UTC", maxDecisions: 5, maxLines: 28, previous: null };

describe("render the digest", () => {
  test("header, grouped decisions with options, queued, automations, hint", () => {
    const { text, map } = renderDigest([
      item({}),
      item({ key: "task:c2", title: "Pick a name", question: "Which name?", options: ["Short", "Long"], recommended: "Short", taskId: "c2", group: "Beta" }),
      item({ key: "task:c3", title: "Review the docs", question: null, options: [], recommended: null, taskId: "c3" }),
      item({ key: "topic:t1", source: "chat", title: "Chat asks a question", question: null, options: [], recommended: null, taskId: null, group: "Chats" }),
      item({ key: "job:j1", source: "job", title: "Nightly backup", question: null, options: [], recommended: null, taskId: null, group: "Automations" }),
    ], opts);
    expect(text).toBe([
      "Punto (nuovo, da Topics) 09/12 14:00",
      "Decisioni per te: rispondi col numero (2). In coda: 2.",
      "",
      "1 Alpha",
      "1.1 Ship the release: Land it now?",
      "    1) Land it · 2) Wait for CI (consigliata: Land it)",
      "2 Beta",
      "2.1 Pick a name: Which name?",
      "    1) Short · 2) Long (consigliata: Short)",
      "",
      "Automazioni in errore: 1 (4.1 Nightly backup)",
      REPLY_HINT,
    ].join("\n"));
    expect(map.map((e) => [e.n, e.kind])).toEqual([["1.1", "decision"], ["2.1", "decision"], ["1.2", "queued"], ["3.1", "queued"], ["4.1", "info"]]);
  });

  test("only maxDecisions questions are decisions, the rest is queued", () => {
    const { map } = renderDigest([item({}), item({ key: "task:c2", taskId: "c2" })], { ...opts, maxDecisions: 1 });
    expect(map.map((e) => e.kind)).toEqual(["decision", "queued"]);
  });

  test("a group holds nine numbers, the tenth opens a new group", () => {
    const numbers = assignNumbers(Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, group: "Alpha" })), []);
    expect(numbers.get("k8")).toBe("1.9");
    expect(numbers.get("k9")).toBe("2.1");
  });

  test("same day: an item keeps its number and a gone item's number is not given to another", () => {
    const first = renderDigest([item({}), item({ key: "task:c2", taskId: "c2" })], opts);
    const previous = { at: at.toISOString(), day: first.day, map: first.map, text: first.text };
    const later = renderDigest([item({ key: "task:c2", taskId: "c2" }), item({ key: "task:c9", taskId: "c9" })], { ...opts, now: new Date("2026-12-09T19:00:00Z"), previous });
    expect(later.map.find((e) => e.key === "task:c2")!.n).toBe("1.2");
    expect(later.map.find((e) => e.key === "task:c9")!.n).toBe("1.3");
    const nextDay = renderDigest([item({ key: "task:c2", taskId: "c2" })], { ...opts, now: new Date("2026-12-10T09:00:00Z"), previous });
    expect(nextDay.map[0]!.n).toBe("1.1");
  });

  test("long rows are cut and the text stays within maxLines", () => {
    const many = Array.from({ length: 40 }, (_, i) => item({ key: `topic:t${i}`, source: "chat", title: "x".repeat(300), options: [], recommended: null, taskId: null, group: "Chats" }));
    const { text } = renderDigest(many, { ...opts, maxLines: 12 });
    const lines = text.split("\n");
    expect(lines.length).toBeLessThanOrEqual(12);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(170);
    expect(text).toContain("In coda: 40");
    expect(text).not.toContain("xxxx");
    expect(lines.at(-1)).toBe(REPLY_HINT);
  });

  test("no project id or slug ever shows in the text", () => {
    const projectId = "topics-app-heb33m";
    const { text } = renderDigest([item({ projectId, group: "Topics" })], opts);
    expect(text).not.toContain(projectId);
    expect(text).not.toMatch(/heb33m/);
    expect(text).toContain("1 Topics");
  });
});
