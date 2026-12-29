/**
 * The brakes of the turn a `turn-end` hook asks for, on a real table and
 * without a route.
 * @covers HOOKS-04
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { HOOK_CONTINUATION_LIMIT, HOOK_CONTINUATION_TOTAL_LIMIT, continueAfterTurnEndHook, goalBoughtTurn, hookChainLength, lastRowIdOf } from "./hook-continuation";

function db() {
  const d = new Database(":memory:");
  d.run(`CREATE TABLE messages (id TEXT PRIMARY KEY, session_key TEXT, role TEXT, content TEXT, blocks TEXT, sort_order INTEGER, parent_id TEXT)`);
  let n = 0;
  let prev: string | null = null;
  const add = (role: string, blocks?: unknown[]) => {
    const id = `m${++n}`;
    d.query(`INSERT INTO messages VALUES (?, 's', ?, 'x', ?, ?, ?)`).run(id, role, blocks ? JSON.stringify(blocks) : null, n, prev);
    prev = id;
    return id;
  };
  return { d, add };
}
const HOOK = [{ kind: "hook-nudge", attempt: 1 }];

describe("hookChainLength: counted on the rows, reset by the person and by an outside event", () => {
  test("machine rows in between neither count nor reset the chain (review of PR 1623, defect 1)", () => {
    const { d, add } = db();
    add("user"); add("assistant");
    add("user", HOOK); add("assistant");
    add("user", [{ kind: "goal-nudge", attempt: 1 }]); add("assistant");
    add("user", HOOK); add("assistant");
    add("user", [{ kind: "process-exit", processId: "p", exitCode: 0, label: "x" }]); add("assistant");
    add("user", HOOK); add("assistant");
    expect(hookChainLength(d, "s")).toBe(3);
  });

  test("a resume's unmarked row (its answer carries `ripreso`) does not reset it either", () => {
    const { d, add } = db();
    add("user"); add("assistant");
    add("user", HOOK); add("assistant");
    add("user"); add("assistant", [{ kind: "ripreso", attempt: 1 }]);
    add("user", HOOK); add("assistant");
    expect(hookChainLength(d, "s")).toBe(2);
  });

  const RESULT = [{ kind: "subagent-result", results: [], wake: true }];
  const GOAL = [{ kind: "goal-nudge", attempt: 1 }];
  const route = { from: { kind: "chat", id: "t2", name: "other" } };

  test("a nudge, then a sub-agent's result: the count goes back to 0", () => {
    const { d, add } = db();
    add("user"); add("assistant");
    add("user", HOOK); add("assistant");
    add("user", RESULT); add("assistant");
    expect(hookChainLength(d, "s")).toBe(0);
    add("user", HOOK); add("assistant");
    expect(hookChainLength(d, "s")).toBe(1);
  });

  test("a nudge, then a goal nudge: the count stays", () => {
    const { d, add } = db();
    add("user"); add("assistant");
    add("user", HOOK); add("assistant");
    add("user", GOAL); add("assistant");
    expect(hookChainLength(d, "s")).toBe(1);
  });

  const EVENTS: Array<[string, unknown[]]> = [
    ["a command's end", [{ kind: "process-exit", processId: "p", exitCode: 0, label: "x", wake: true }]],
    ["a card's outcome or a mail wait", [{ kind: "dispatched-envelope", wake: true }]],
    ["a scheduled job", [{ kind: "scheduled-job", jobId: "j", runId: "r" }]],
    ["another chat's message", [{ kind: "agent-message", route }]],
    ["another chat's dispatch", [{ kind: "dispatched-envelope", route }]],
    ["a person's words relayed by a channel", [{ kind: "dispatched-envelope", byPerson: true }]],
  ];
  for (const [name, mark] of EVENTS) {
    test(`${name} opens a new round`, () => {
      const { d, add } = db();
      add("user", HOOK); add("assistant");
      add("user", mark); add("assistant");
      expect(hookChainLength(d, "s")).toBe(0);
    });
  }

  const CONTINUATIONS: Array<[string, unknown[]]> = [
    ["the board's own envelope", [{ kind: "dispatched-envelope" }]],
    ["a resent copy of a wake (no `wake`)", [{ kind: "subagent-result", results: [] }]],
    ["the resume after the tool budget", [{ kind: "tool-budget-resume" }]],
  ];
  for (const [name, mark] of CONTINUATIONS) {
    test(`${name} does not open a new round`, () => {
      const { d, add } = db();
      add("user", HOOK); add("assistant");
      add("user", mark); add("assistant", mark[0] && (mark[0] as { kind: string }).kind === "tool-budget-resume" ? [{ kind: "ripreso" }] : undefined);
      expect(hookChainLength(d, "s")).toBe(1);
    });
  }

  test("a resume of a scheduled job's turn does not open a new round, a wake resumed later still did", () => {
    const { d, add } = db();
    add("user", HOOK); add("assistant");
    add("user", [{ kind: "scheduled-job", jobId: "j", runId: "r" }]); add("assistant", [{ kind: "ripreso" }]);
    expect(hookChainLength(d, "s")).toBe(1);
    add("user", RESULT); add("assistant", [{ kind: "ripreso" }]);
    expect(hookChainLength(d, "s")).toBe(0);
  });

  test("a nudge and a result, 12 times over: nothing past the tenth, until the person writes", async () => {
    const { d, add } = db();
    add("user");
    const sent: string[] = [];
    const log: string[] = [];
    // The route's own order: count, last row, then the hook's request under the brakes.
    const turnEnds = () => continueAfterTurnEndHook(
      { ...base, chainLength: hookChainLength(d, "s"), turnLastRowId: add("assistant") },
      { db: d, resend: async () => { add("user", HOOK); add("assistant"); }, log: (m) => log.push(m) },
    );
    for (let i = 0; i < 12; i++) {
      sent.push(await turnEnds());
      add("user", RESULT);
    }
    expect(sent).toEqual([...Array(HOOK_CONTINUATION_TOTAL_LIMIT).fill("sent"), "capped", "capped"]);
    expect(log.at(-1)).toContain("total ceiling");
    // Still a chain for the hook to see: `stop_hook_active` stays true.
    expect(hookChainLength(d, "s")).toBe(HOOK_CONTINUATION_TOTAL_LIMIT);
    add("user");
    expect(hookChainLength(d, "s")).toBe(0);
    expect(await turnEnds()).toBe("sent");
  });

  test("the total outlives a page of events between two continuations", () => {
    const { d, add } = db();
    add("user");
    for (let i = 0; i < HOOK_CONTINUATION_TOTAL_LIMIT; i++) {
      add("user", HOOK);
      for (let j = 0; j < 20; j++) add("user", RESULT);
    }
    expect(hookChainLength(d, "s")).toBe(HOOK_CONTINUATION_TOTAL_LIMIT);
  });

  const REOPENS: Array<[string, unknown[] | undefined, number]> = [
    ["the person's words", undefined, 0],
    ["a person's words relayed by a channel", [{ kind: "dispatched-envelope", byPerson: true }], 0],
    ["the person steering", [{ kind: "steered" }], 0],
    ["an agent steering", [{ kind: "steered", byAgent: true }], HOOK_CONTINUATION_TOTAL_LIMIT],
    ["another chat's message", [{ kind: "agent-message", route }], HOOK_CONTINUATION_TOTAL_LIMIT],
    ["a scheduled job", [{ kind: "scheduled-job", jobId: "j", runId: "r" }], HOOK_CONTINUATION_TOTAL_LIMIT],
  ];
  for (const [name, mark, expected] of REOPENS) {
    test(`past the total ceiling, ${name} leaves the count at ${expected}`, () => {
      const { d, add } = db();
      add("user");
      for (let i = 0; i < HOOK_CONTINUATION_TOTAL_LIMIT; i++) add("user", HOOK);
      add("user", mark);
      expect(hookChainLength(d, "s")).toBe(expected);
    });
  }

  test("the person's words reset it", () => {
    const { d, add } = db();
    add("user", HOOK); add("assistant");
    add("user", HOOK); add("assistant");
    add("user"); add("assistant");
    expect(hookChainLength(d, "s")).toBe(0);
    add("user", HOOK);
    expect(hookChainLength(d, "s")).toBe(1);
  });
});

const base = {
  sessionKey: "s", subagentChat: false, text: "carry on", chainLength: 0,
  endedCleanly: true, pendingAsk: false, goalOwnsTurn: false,
};

function deps(d: Database, resend: () => Promise<void> = async () => {}) {
  const sent: unknown[] = [];
  const log: string[] = [];
  return { sent, log, deps: { db: d, resend: async (i: unknown) => { sent.push(i); await resend(); }, log: (m: string) => log.push(m) } };
}

describe("continueAfterTurnEndHook", () => {
  test("sends the text once, marked hook-nudge, with the next attempt", async () => {
    const { d, add } = db();
    const last = add("assistant");
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, chainLength: 1, turnLastRowId: last }, x.deps)).toBe("sent");
    expect(x.sent).toEqual([{ sessionKey: "s", text: "carry on", attempt: 2, mark: "hook-nudge" }]);
  });

  test(`at ${HOOK_CONTINUATION_LIMIT} in a row: ignored and logged`, async () => {
    const { d, add } = db();
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, chainLength: HOOK_CONTINUATION_LIMIT, turnLastRowId: add("assistant") }, x.deps)).toBe("capped");
    expect(x.sent).toEqual([]);
    expect(x.log[0]).toContain("ceiling");
  });

  test("a newer row since the turn ended: the verdict is stale, not sent (defect 2)", async () => {
    const { d, add } = db();
    const last = add("assistant");
    add("user"); add("assistant");
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, turnLastRowId: last }, x.deps)).toBe("stale");
    expect(x.sent).toEqual([]);
  });

  test("a native sub-agent's chat is never continued by a hook (defect 4)", async () => {
    const { d, add } = db();
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, subagentChat: true, turnLastRowId: add("assistant") }, x.deps)).toBe("subagent");
    expect(x.sent).toEqual([]);
  });

  test("goalBoughtTurn: only a continuation or a resume the goal loop sent", () => {
    expect(goalBoughtTurn("continued")).toBe(true);
    expect(goalBoughtTurn("tool-budget-resumed")).toBe(true);
    for (const o of ["achieved", "capped", "stalled", "blocked", "undecided", "busy", "skipped", "background", "error"]) expect(goalBoughtTurn(o)).toBe(false);
  });

  test("a machine notice written after the turn (a goal's stop line) is not a newer turn", async () => {
    const { d, add } = db();
    const last = add("assistant");
    add("assistant", [{ kind: "goal-stop", reason: "capped" }]);
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, turnLastRowId: last }, x.deps)).toBe("sent");
  });

  test("the goal loop bought a turn for this end: the hook does not buy a second one (defect 5)", async () => {
    const { d, add } = db();
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, goalOwnsTurn: true, turnLastRowId: add("assistant") }, x.deps)).toBe("goal-owns");
    expect(x.sent).toEqual([]);
  });

  test("a turn that did not end on its own, or waits on a question, is not continued", async () => {
    const { d, add } = db();
    const last = add("assistant");
    const x = deps(d);
    expect(await continueAfterTurnEndHook({ ...base, endedCleanly: false, turnLastRowId: last }, x.deps)).toBe("not-clean");
    expect(await continueAfterTurnEndHook({ ...base, pendingAsk: true, turnLastRowId: last }, x.deps)).toBe("waiting-human");
    expect(x.sent).toEqual([]);
  });

  test("never fatal: a 409 from the route is a log line, not a throw", async () => {
    const { d, add } = db();
    const x = deps(d, async () => { throw new Error("the chat route answered 409"); });
    expect(await continueAfterTurnEndHook({ ...base, turnLastRowId: add("assistant") }, x.deps)).toBe("failed");
    expect(x.log[0]).toContain("409");
  });

  test("lastRowIdOf: the newest row of the session", () => {
    const { d, add } = db();
    expect(lastRowIdOf(d, "s")).toBeNull();
    add("user");
    const newest = add("assistant");
    expect(lastRowIdOf(d, "s")).toBe(newest);
  });
});
