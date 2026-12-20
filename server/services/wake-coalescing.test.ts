/**
 * Automatic wakes are merged: calm news waits for a quiet stretch, a failure or
 * a question goes at once, and a sub-agent result about a card the chat gets an
 * outcome for adds no turn. Scaled-down windows, a fake chat route.
 * @covers SUBAGENT-12
 * @covers CHAT-TASK-CARD-01
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { createCardOutcomeWake, type CardFrame } from "./card-outcome-wake";
import { createSubagentWake } from "./subagent-wake";
import type { SubAgentResult } from "../lib/subagent-result";
import { _resetCardOutcomeRegistry } from "../lib/card-outcome-registry";
import { wakeDeadline } from "../lib/wake-window";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// 1 "minute" = 20 ms: gaps of 60 s become 20 ms, the 3-minute quiet window 60 ms.
const W = { debounceMs: 5, quietMs: 60, maxWaitMs: 400, pollMs: 2 };

const frame = (id: string, over: Partial<CardFrame> = {}): CardFrame => ({
  id, text: `Card ${id}`, status: "review", dispatchState: "needs_input", openerTopicId: "topic-a",
  updatedAt: new Date().toISOString(), recentComments: [], ...over,
});

function cardHarness() {
  const posted: string[] = [];
  const wake = createCardOutcomeWake({
    ...W, isBusy: () => false, sessionKeyOfTopic: (t) => `session:${t}`, canWake: () => "wake",
    route: async (req) => {
      posted.push(((await req.json()) as { messages: Array<{ content: string }> }).messages[0]!.content);
      return new Response("data: [DONE]\n\n");
    },
  });
  return { wake, posted };
}

beforeEach(() => _resetCardOutcomeRegistry());

describe("wakeDeadline", () => {
  const w = { urgentMs: 10, quietMs: 100, maxMs: 300 };
  test("calm waits for quiet, capped; urgent goes early and pulls the rest", () => {
    expect(wakeDeadline([], w)).toBeNull();
    expect(wakeDeadline([{ at: 0, urgent: false }, { at: 60, urgent: false }], w)).toBe(160);
    expect(wakeDeadline([{ at: 0, urgent: false }, { at: 250, urgent: false }], w)).toBe(300);
    expect(wakeDeadline([{ at: 0, urgent: false }, { at: 50, urgent: true }], w)).toBe(60);
  });
});

describe("card outcomes", () => {
  test("five outcomes 'a minute' apart are one turn", async () => {
    const h = cardHarness();
    for (let i = 1; i <= 5; i++) { h.wake.observe(frame(`c${i}`)); await sleep(20); }
    await h.wake.idle();
    expect(h.posted).toHaveLength(1);
    for (let i = 1; i <= 5; i++) expect(h.posted[0]).toContain(`task_id="c${i}"`);
  });

  test("a failure goes at once and takes the waiting outcome with it", async () => {
    const h = cardHarness();
    h.wake.observe(frame("calm"));
    h.wake.observe(frame("bad", { status: "todo", dispatchState: "failed" }));
    await sleep(30);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toContain('task_id="calm"');
    expect(h.posted[0]).toContain('status="failed"');
  });

  test("a review with a question for a person goes at once", async () => {
    const h = cardHarness();
    h.wake.observe(frame("ask", { humanAsk: "Which branch?" }));
    await sleep(30);
    expect(h.posted).toHaveLength(1);
  });
});

describe("sub-agent results", () => {
  const res = (over: Partial<SubAgentResult>): SubAgentResult => ({
    agentId: "a1", name: "w", turn: 1, status: "completed", partial: false, text: "Done.",
    model: "m", agentType: "t", durationMs: 1, cwd: "/p", branch: null, ...over,
  });
  function subHarness() {
    const posted: string[] = [];
    const rows: string[] = [];
    const wake = createSubagentWake({
      ...W, endGraceMs: 10, isBusy: () => false, canWake: () => "wake",
      route: async (req) => {
        posted.push(((await req.json()) as { messages: Array<{ content: string }> }).messages[0]!.content);
        return new Response("data: [DONE]\n\n");
      },
    });
    const ask = (r: SubAgentResult) => wake.request({ parentSessionKey: "session:topic-a", result: r, writeRow: () => rows.push(r.agentId), settle: () => {} });
    return { wake, posted, rows, ask };
  }

  test("completed results spaced out are one turn; a failed one goes at once", async () => {
    const h = subHarness();
    for (let i = 1; i <= 3; i++) { h.ask(res({ agentId: `a${i}` })); await sleep(20); }
    await h.wake.idle();
    expect(h.posted).toHaveLength(1);
    h.ask(res({ agentId: "f", status: "failed" }));
    await sleep(30);
    expect(h.posted).toHaveLength(2);
  });

  test("a result that reports a card with an outcome queued adds no turn, only its row", async () => {
    const cards = cardHarness();
    const h = subHarness();
    cards.wake.observe(frame("deadbeef-1234"));
    h.ask(res({ agentId: "a1", text: "Card deadbeef finished, branch pushed." }));
    h.ask(res({ agentId: "a2", text: "Unrelated report" }));
    await Promise.all([cards.wake.idle(), h.wake.idle()]);
    expect(cards.posted).toHaveLength(1);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toContain('agent_id="a2"');
    expect(h.posted[0]).not.toContain('agent_id="a1"');
    expect(h.rows).toContain("a1");
  });
  test("a calm result naming a card whose outcome was delivered and whose margin expired wakes", async () => {
    const cards = cardHarness();
    const h = subHarness();
    cards.wake.observe(frame("deadbeef-1234"));
    await cards.wake.idle();
    expect(cards.posted).toHaveLength(1);
    await sleep(90); // past the quiet-window margin (60 ms)
    h.ask(res({ agentId: "a1", text: "Card deadbeef: da rimandare." }));
    await h.wake.idle();
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toContain('agent_id="a1"');
  });

  test("an outcome held back by the project pause covers nothing: the result wakes", async () => {
    const posted: string[] = [];
    const cards = createCardOutcomeWake({
      ...W, isBusy: () => false, sessionKeyOfTopic: (t) => `session:${t}`, canWake: () => "wake",
      pausedProject: () => "project-1",
      route: async (req) => { posted.push(String(req.url)); return new Response("data: [DONE]\n\n"); },
    });
    const h = subHarness();
    cards.observe(frame("deadbeef-1234"));
    h.ask(res({ agentId: "a1", text: "Card deadbeef: da rimandare." }));
    await h.wake.idle();
    expect(h.posted).toHaveLength(1);
  });
});
