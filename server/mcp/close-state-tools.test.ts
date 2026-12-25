/**
 * `declare_close_state`: what it refuses before calling the server, what it
 * sends, and how it reads the verdict back.
 * @covers CHAT-CLOSE-02
 */
import { describe, expect, test } from "bun:test";
import { CLOSE_STATE_TOOLS, callDeclareCloseState } from "./close-state-tools";
import { isToolAllowedForProfile, toolsForProfile } from "./topics-mcp-server";
import type { CloseState, CloseWait } from "../../shared/close-state";

const ARGS = { baseUrl: "http://topics.test", sessionKey: "topic:close/1" };

function fakeServer(state: Partial<CloseState> | null) {
  const calls: { url: string; method?: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ state: state && { waits: [], handoff: null, ...state } }));
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const wait = (kind: CloseWait["kind"], label: string, extra: Partial<CloseWait> = {}): CloseWait => ({
  key: `${kind}:${label}`, kind, label, ...extra,
});

const closable = { state: "closable", reason: "Done" };
const waiting = (...waits: unknown[]) => ({ state: "waiting", reason: "Not yet", waits });

describe("declare_close_state", () => {
  test("sends the declaration to the session route", async () => {
    const server = fakeServer({ phase: "closable" });
    expect(await callDeclareCloseState(ARGS, closable, server.fetchImpl)).toBe("Declared: the chat can be closed.");
    expect(server.calls).toEqual([{
      url: "http://topics.test/api/sessions/topic%3Aclose%2F1/close-state",
      method: "PUT",
      body: { state: "closable", reason: "Done", waits: [] },
    }]);
  });

  test("sends each wait with the fields its kind owns", async () => {
    const server = fakeServer({ phase: "waiting" });
    await callDeclareCloseState(ARGS, waiting(
      { kind: "pr", repo: "owner/name", number: 12, who: "ignored" },
      { kind: "card", task_id: "abc", note: "review" },
      { kind: "person", who: "the reviewer" },
      { kind: "time", at: "2030-01-01T09:00:00Z" },
    ), server.fetchImpl);
    expect((server.calls[0].body as { waits: unknown }).waits).toEqual([
      { kind: "pr", repo: "owner/name", number: 12 },
      { kind: "card", task_id: "abc", note: "review" },
      { kind: "person", who: "the reviewer" },
      { kind: "time", at: "2030-01-01T09:00:00Z" },
    ]);
  });

  test.each([
    [{ reason: "x" }, "'state' must be"],
    [{ state: "done", reason: "x" }, "'state' must be"],
    [{ state: "closable", reason: "  " }, "'reason'"],
    [{ ...closable, waits: "pr" }, "'waits' must be an array"],
    [{ ...closable, waits: [{ kind: "person", who: "a" }] }, "not allowed when state is closable"],
    [{ state: "waiting", reason: "x" }, "required when state is waiting"],
    [waiting(), "required when state is waiting"],
    [waiting("pr"), "waits[0] must be an object"],
    [waiting({ kind: "mail" }), "waits[0].kind"],
    [waiting({ kind: "pr", repo: "name", number: 1 }), "waits[0].repo"],
    [waiting({ kind: "pr", repo: "owner/name" }), "waits[0].number"],
    [waiting({ kind: "card" }), "waits[0].task_id"],
    [waiting({ kind: "person", who: "" }), "waits[0].who"],
    [waiting({ kind: "time", at: "tomorrow" }), "waits[0].at"],
  ])("refuses %j before calling the server", async (input, message) => {
    const server = fakeServer({ phase: "closable" });
    const failure = await callDeclareCloseState(ARGS, input, server.fetchImpl).then(() => "", (e: Error) => e.message);
    expect(failure).toStartWith("declare_close_state: ");
    expect(failure).toContain(message);
    expect(server.calls).toEqual([]);
  });

  test("closable with something still on record names what blocks", async () => {
    const server = fakeServer({ phase: "waiting", waits: [wait("card", "Fix the tray"), wait("goal", "Ship it")] });
    expect(await callDeclareCloseState(ARGS, closable, server.fetchImpl)).toBe(
      'Declared closable, but still pending: card "Fix the tray", goal "Ship it"; close or withdraw them, or declare what you wait for.',
    );
  });

  test("working with no waits is a successful declaration", async () => {
    const server = fakeServer({ phase: "working" });
    expect(await callDeclareCloseState(ARGS, closable, server.fetchImpl)).toBe("Declared: it shows once this turn ends.");
  });

  test("waiting reads the waits back", async () => {
    const server = fakeServer({ phase: "waiting", waits: [wait("pr", "", { repo: "owner/name", prNumber: 12 }), wait("question", "")] });
    expect(await callDeclareCloseState(ARGS, waiting({ kind: "person", who: "a" }), server.fetchImpl)).toBe(
      "Declared: waiting for pr owner/name#12, question.",
    );
  });

  test("waiting during the turn falls back on what was declared", async () => {
    const server = fakeServer({ phase: "working" });
    expect(await callDeclareCloseState(ARGS, waiting({ kind: "person", who: "the reviewer" }), server.fetchImpl)).toBe(
      'Declared: waiting for person "the reviewer". It shows once this turn ends.',
    );
  });

  test("waiting on something already settled says the chat is closable", async () => {
    const server = fakeServer({ phase: "closable" });
    expect(await callDeclareCloseState(ARGS, waiting({ kind: "card", task_id: "abc" }), server.fetchImpl)).toContain("can be closed");
  });

  test("a chat with no verdict is said as such", async () => {
    const server = fakeServer(null);
    expect(await callDeclareCloseState(ARGS, closable, server.fetchImpl)).toContain("no close state");
  });

  test("the description stays short and board profiles do not get the tool", () => {
    expect(CLOSE_STATE_TOOLS[0].description.length).toBeLessThanOrEqual(450);
    expect(toolsForProfile(undefined).map((t) => t.name)).toContain("declare_close_state");
    for (const profile of ["dispatch", "codex-dispatch", "global-orchestrator"]) {
      expect(toolsForProfile(profile).map((t) => t.name)).not.toContain("declare_close_state");
      expect(isToolAllowedForProfile(profile, "declare_close_state")).toBe(false);
    }
  });
});
