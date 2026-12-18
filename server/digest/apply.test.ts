/** @covers HOLD-43 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyReply } from "./apply";
import type { DigestItem } from "./items";
import { renderDigest } from "./render";
import { readDigestState, writeDigestState, type DigestState } from "./state";

const item = (over: Partial<DigestItem>): DigestItem => ({
  key: "task:c1", source: "card", group: "Alpha", title: "Ship", question: "Land it?", options: ["Land it (recommended)", "Wait"],
  recommended: "Land it (recommended)", signature: "s1", since: 1, due: null, taskId: "c1", projectId: "p1", askId: "q1", ...over,
});
const items = [
  item({}),
  item({ key: "task:c2", taskId: "c2", question: null, options: [], recommended: null, askId: null, title: "Docs" }),
  item({ key: "topic:t1", source: "chat", group: "Chats", taskId: null, projectId: null, options: [], recommended: null, askId: null, title: "Chat" }),
];
const stateOf = (list: DigestItem[]): DigestState => {
  const r = renderDigest(list, { now: new Date("2026-12-09T09:00:00Z"), tz: "UTC", maxDecisions: 5, maxLines: 28, previous: null });
  return { at: "2026-12-09T09:00:00Z", day: r.day, map: r.map, text: r.text };
};

function recorder() {
  const posted: Array<{ projectId: string; taskId: string; body: { content: string; answerTo?: string } }> = [];
  return { posted, postCardComment: async (projectId: string, taskId: string, body: { content: string; answerTo?: string }) => { posted.push({ projectId, taskId, body }); return { ok: true, status: 201, delivery: "answered" }; } };
}

let dir: string | null = null;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });

describe("apply a digest reply", () => {
  test("a question card is answered with answerTo, a card without options gets a comment", async () => {
    const r = recorder();
    const out = await applyReply("1.1 2, 1.2 no: not yet", stateOf(items), { current: () => items, postCardComment: r.postCardComment });
    expect(out.ok).toBe(true);
    expect(r.posted).toEqual([
      { projectId: "p1", taskId: "c1", body: { content: "Wait", answerTo: "q1" } },
      { projectId: "p1", taskId: "c2", body: { content: "no: not yet" } },
    ]);
    expect(out.applied.map((a) => a.action)).toEqual(["answered", "commented"]);
  });

  test("a chat row is sent back to the app, a changed or gone item is refused", async () => {
    const r = recorder();
    const sent = stateOf(items);
    const out = await applyReply("2.1 hi, 1.1 ok, 1.2 a note", sent, { current: () => [item({ signature: "s2" })], postCardComment: r.postCardComment });
    expect(out.ok).toBe(false);
    expect(out.errors).toEqual([
      expect.stringContaining("no longer waits"),
      "1.1 changed since the digest: open it in the app.",
      expect.stringContaining("no longer waits"),
    ]);
    const chat = await applyReply("2.1 hello", sent, { current: () => items, postCardComment: r.postCardComment });
    expect(chat.errors).toEqual(["2.1 (Chat) is not answerable from the digest: open it in the app."]);
    expect(r.posted).toEqual([]);
  });

  test("a bare number shows the item, no digest sent is said", async () => {
    const shown = await applyReply("1.1", stateOf(items), { current: () => items, postCardComment: recorder().postCardComment });
    expect(shown.applied[0]).toMatchObject({ action: "shown", content: "Ship\nLand it?\n1) Land it\n2) Wait" });
    expect((await applyReply("ok", null, { current: () => items, postCardComment: recorder().postCardComment })).errors).toEqual(["No digest has been sent yet."]);
  });

  // @covers HOLD-45
  test("a text that is not a reply is not understood, a reply is", async () => {
    const deps = { current: () => items, postCardComment: recorder().postCardComment };
    expect((await applyReply("che ore sono?", stateOf(items), deps)).understood).toBe(false);
    expect((await applyReply("ok", null, deps)).understood).toBe(false);
    expect((await applyReply("ok", stateOf(items), deps)).understood).toBe(true);
  });

  // @covers HOLD-45
  test("a bare ok that applies nothing is not a reply", async () => {
    const gone = { current: () => [], postCardComment: recorder().postCardComment };
    expect((await applyReply("ok", stateOf(items), gone)).understood).toBe(false);
    expect((await applyReply("1.1 ok", stateOf(items), gone)).understood).toBe(true);
  });

  test("the state file round-trips, and an unreadable one reads as none", () => {
    dir = mkdtempSync(join(tmpdir(), "digest-state-"));
    const file = join(dir, "decision-digest.json");
    const state = stateOf(items);
    writeDigestState(file, state);
    expect(readDigestState(file)).toEqual(state);
    writeDigestState(file, { nope: true } as never);
    expect(readDigestState(file)).toBeNull();
    expect(readDigestState(join(dir, "missing.json"))).toBeNull();
  });
});
