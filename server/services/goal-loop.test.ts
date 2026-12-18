/**
 * The brakes of the auto-continuation, one test each.
 *
 * The `continue` case is one line; the rest of this file is the "no"s, and that
 * proportion is the point: a loop that spends real turns is only as safe as the
 * conditions under which it refuses to spend one.
 *
 * @covers CHAT-GOALLOOP-01
 */
import { describe, it, expect } from "bun:test";
import {
  GOAL_JUDGE_PROMPT,
  IDLE_TURNS_LIMIT,
  MAX_GOAL_CONTINUATIONS,
  goalJudgeModel,
  goalLoopStep,
  goalNudgeText,
  goalStopNotice,
  parseGoalVerdict,
  turnCanContinueGoal,
  toolBudgetResumeStep,
  toolBudgetStopNotice,
  TOOL_BUDGET_RESUME_TEXT,
} from "./goal-loop";
import type { FinishedTurn } from "./goal-loop";
import type { TopicGoal } from "../../shared/types";

const goal = (over: Partial<TopicGoal> = {}): TopicGoal => ({
  id: "g1",
  topicId: "t1",
  content: "portare la barra a verde",
  status: "active",
  createdBy: "human",
  createdAt: "2026-09-03T00:00:00.000Z",
  closedAt: null,
  steps: [],
  continuations: 0,
  idleTurns: 0,
  loopState: "running",
  ...over,
});

const turn = (over: Partial<FinishedTurn> = {}): FinishedTurn => ({
  dispatched: false,
  end: "end_turn",
  discarded: false,
  pendingAsk: false,
  usedTools: true,
  lastAssistantText: "ho fatto meta' del lavoro",
  ...over,
});

describe("turnCanContinueGoal", () => {
  it("says yes to a clean turn with an active goal", () => {
    expect(turnCanContinueGoal(turn(), goal())).toBe(true);
  });

  it("says no without a goal, or on a goal that is not active", () => {
    expect(turnCanContinueGoal(turn(), null)).toBe(false);
    expect(turnCanContinueGoal(turn(), goal({ status: "achieved" }))).toBe(false);
  });

  it("says no on a dispatched turn: the board has its own loop", () => {
    expect(turnCanContinueGoal(turn({ dispatched: true }), goal())).toBe(false);
  });

  it("says no on a turn that did not end by itself", () => {
    for (const end of ["max_tokens", "cancelled", "error", "refusal"]) {
      expect(turnCanContinueGoal(turn({ end }), goal())).toBe(false);
    }
  });

  it("says no when the turn is parked on a question to the human", () => {
    expect(turnCanContinueGoal(turn({ pendingAsk: true }), goal())).toBe(false);
  });

  it("says no on a discarded (empty) turn", () => {
    expect(turnCanContinueGoal(turn({ discarded: true }), goal())).toBe(false);
  });

  it("says no once the loop is blocked or stopped: that is the Stop button", () => {
    expect(turnCanContinueGoal(turn(), goal({ loopState: "blocked" }))).toBe(false);
    expect(turnCanContinueGoal(turn(), goal({ loopState: "stopped" }))).toBe(false);
  });

  it("says no while the session's background work runs, and yes again once it reports", () => {
    // Card C6, chat 7e9caa28, 24/09: five nudges in 104 s while it waited for
    // five of its own verifiers, each answer "still running" and each a paid
    // turn. The turn that used tools to check is exactly the one that used to
    // pass every other brake.
    expect(turnCanContinueGoal(turn({ backgroundWork: true, usedTools: true }), goal())).toBe(false);
    // The CLI wakes itself when the last task reports; that turn is judged.
    expect(turnCanContinueGoal(turn({ backgroundWork: false }), goal())).toBe(true);
  });
});

describe("goalLoopStep", () => {
  const counters = { continuations: 0, idleTurns: 0, state: "running" as const };

  it("continues, and numbers the attempt", () => {
    const d = goalLoopStep({ verdict: "continue", counters, usedTools: true });
    expect(d.action).toEqual({ kind: "continue", attempt: 1 });
    expect(d.loop).toEqual({ continuations: 1, idleTurns: 0, state: "running" });
  });

  it("closes the goal when the judge says it is met", () => {
    const d = goalLoopStep({ verdict: "met", counters, usedTools: true });
    expect(d.action.kind).toBe("achieved");
    expect(d.loop.state).toBe("stopped");
  });

  it("waits for the human when the judge sees a question", () => {
    const d = goalLoopStep({ verdict: "blocked_on_user", counters: { ...counters, idleTurns: 1 }, usedTools: false });
    expect(d.action.kind).toBe("blocked");
    expect(d.loop.state).toBe("blocked");
    expect(d.loop.idleTurns).toBe(0);
  });

  it("does nothing at all when the judge is unreadable", () => {
    const d = goalLoopStep({ verdict: null, counters, usedTools: true });
    expect(d.action.kind).toBe("undecided");
    expect(d.loop).toEqual(counters);
  });

  it("pauses after two turns in a row that ran no tool, until the person's next message", () => {
    const first = goalLoopStep({ verdict: "continue", counters, usedTools: false });
    expect(first.action).toEqual({ kind: "continue", attempt: 1 });
    expect(first.loop.idleTurns).toBe(1);

    const second = goalLoopStep({ verdict: "continue", counters: first.loop, usedTools: false });
    expect(second.action.kind).toBe("stalled");
    // A pause (`blocked`), not a stop: the person's next message lifts it.
    expect(second.loop.state).toBe("blocked");
    expect(IDLE_TURNS_LIMIT).toBe(2);
  });

  it("forgets the idle streak as soon as a turn does work", () => {
    const idle = goalLoopStep({ verdict: "continue", counters, usedTools: false });
    const working = goalLoopStep({ verdict: "continue", counters: idle.loop, usedTools: true });
    expect(working.action.kind).toBe("continue");
    expect(working.loop.idleTurns).toBe(0);
  });

  it("stops at the ceiling and does not spend one more turn", () => {
    const atCap = { continuations: MAX_GOAL_CONTINUATIONS, idleTurns: 0, state: "running" as const };
    const d = goalLoopStep({ verdict: "continue", counters: atCap, usedTools: true });
    expect(d.action).toEqual({ kind: "capped", attempt: MAX_GOAL_CONTINUATIONS });
    expect(d.loop.state).toBe("stopped");
    expect(d.loop.continuations).toBe(MAX_GOAL_CONTINUATIONS);
  });

  it("spends the last continuation before the ceiling, not one less", () => {
    const d = goalLoopStep({
      counters: { continuations: MAX_GOAL_CONTINUATIONS - 1, idleTurns: 0, state: "running" },
      verdict: "continue",
      usedTools: true,
    });
    expect(d.action).toEqual({ kind: "continue", attempt: MAX_GOAL_CONTINUATIONS });
  });
});

describe("parseGoalVerdict", () => {
  it("reads the three bare answers", () => {
    expect(parseGoalVerdict("met")).toBe("met");
    expect(parseGoalVerdict(" continue\n")).toBe("continue");
    expect(parseGoalVerdict("blocked_on_user")).toBe("blocked_on_user");
  });

  it("takes the FIRST verdict of a verbose answer, which is the pick", () => {
    expect(parseGoalVerdict("continue, it is not met yet")).toBe("continue");
    expect(parseGoalVerdict("blocked_on_user - it asked a question, so not continue")).toBe("blocked_on_user");
  });

  it("does not read a verdict out of a word that merely contains one", () => {
    expect(parseGoalVerdict("the metrics are unmet")).toBe(null);
    expect(parseGoalVerdict("")).toBe(null);
    expect(parseGoalVerdict("I cannot answer")).toBe(null);
  });
});

describe("the texts", () => {
  it("puts the objective in the prompt and asks for one word", () => {
    const p = GOAL_JUDGE_PROMPT({
      goal: "portare la barra a verde",
      steps: [{ content: "scrivere il test", status: "completed" }],
      lastAssistantText: "ho scritto il test",
    });
    expect(p).toContain("portare la barra a verde");
    expect(p).toContain("scrivere il test");
    expect(p).toContain("ho scritto il test");
    expect(p).toContain("blocked_on_user");
  });

  it("clips a long last message instead of shipping the whole turn", () => {
    const p = GOAL_JUDGE_PROMPT({ goal: "g", steps: [], lastAssistantText: "x".repeat(5000) });
    expect(p.length).toBeLessThan(3000);
    expect(p).toContain("[...]");
  });

  it("shows the judge the end of a long message, where a question to the human sits", () => {
    // Shape of chat fdde0556 (15/10): 2.6k characters of report, then the choice.
    const report = "Ho estratto i fotogrammi della salita e misurato appoggi e angoli.\n".repeat(40);
    const ask = "**Da decidere**\n1. Procedo con questo piano (consigliata).\n2. Prima la risalita.\n\nOk / ok ma 2 no?";
    const p = GOAL_JUDGE_PROMPT({ goal: "g", steps: [], lastAssistantText: `${report}\n${ask}` });
    expect(p).toContain("Ok / ok ma 2 no?");
    expect(p).toContain("[...]");
    expect(p.length).toBeLessThan(3000);
  });

  it("names both exits in the nudge: close it, or ask and stop", () => {
    const t = goalNudgeText("portare la barra a verde");
    expect(t).toContain("portare la barra a verde");
    expect(t).toContain("close_goal");
    expect(t).toContain("stop");
  });

  it("writes a notice only for the stops that need explaining", () => {
    expect(goalStopNotice({ kind: "capped", attempt: 20 }, "g")).toContain(String(MAX_GOAL_CONTINUATIONS));
    expect(goalStopNotice({ kind: "stalled" }, "g")).toContain("no tool");
    expect(goalStopNotice({ kind: "continue", attempt: 1 }, "g")).toBe(null);
    expect(goalStopNotice({ kind: "achieved" }, "g")).toBe(null);
    expect(goalStopNotice({ kind: "blocked" }, "g")).toBe(null);
  });
});

describe("our tool budget is a machine end, not a decision", () => {
  it("a turn cut by our tool budget is a candidate for the goal loop; a real provider error is not", () => {
    expect(turnCanContinueGoal(turn({ end: "error", cause: "tool-budget" }), goal())).toBe(true);
    expect(turnCanContinueGoal(turn({ end: "error", cause: "provider-error" }), goal())).toBe(false);
    expect(turnCanContinueGoal(turn({ end: "error", cause: "process-died" }), goal())).toBe(false);
    expect(turnCanContinueGoal(turn({ end: "cancelled", cause: "watchdog" }), goal())).toBe(false);
  });

  it("the budget keeps the other brakes: dispatched, parked on a question, loop not running", () => {
    const cut = { end: "error", cause: "tool-budget" } as const;
    expect(turnCanContinueGoal(turn({ ...cut, dispatched: true }), goal())).toBe(false);
    expect(turnCanContinueGoal(turn({ ...cut, pendingAsk: true }), goal())).toBe(false);
    expect(turnCanContinueGoal(turn(cut), goal({ loopState: "stopped" }))).toBe(false);
  });

  it("without a goal: one resume, then stop, and nothing for any other end", () => {
    const cut = turn({ end: "error", cause: "tool-budget" });
    expect(toolBudgetResumeStep(cut, false)).toBe("resume");
    expect(toolBudgetResumeStep(cut, true)).toBe("stop");
    expect(toolBudgetResumeStep(turn({ end: "error", cause: "provider-error" }), false)).toBe("none");
    expect(toolBudgetResumeStep(turn(), false)).toBe("none");
    expect(toolBudgetResumeStep(turn({ end: "error", cause: "tool-budget", dispatched: true }), false)).toBe("none");
    expect(toolBudgetResumeStep(turn({ end: "error", cause: "tool-budget", pendingAsk: true }), false)).toBe("none");
    expect(toolBudgetResumeStep(turn({ end: "error", cause: "tool-budget", discarded: true }), false)).toBe("none");
  });

  it("the stop notice names the budget and hands over to the human", () => {
    const notice = toolBudgetStopNotice(300);
    expect(notice).toContain("300 giri di tool");
    expect(notice.startsWith("⚠️ ")).toBe(true);
    expect(TOOL_BUDGET_RESUME_TEXT).toContain("not by your choice");
  });
});

describe("goalJudgeModel", () => {
  it("the native engine judges on Haiku 5.5, not on its Opus default", () => {
    expect(goalJudgeModel("topics", {})).toBe("claude-haiku-5-5");
  });

  it("Claude Code keeps Haiku 4.5", () => {
    expect(goalJudgeModel("claude-code", {})).toBe("claude-haiku-4-5");
  });

  it("a provider without a cheap tier gets no model, so its own default answers", () => {
    expect(goalJudgeModel("codex", {})).toBeUndefined();
    expect(goalJudgeModel("openai", { TOPICS_GOAL_JUDGE_MODEL: "claude-sonnet-5-5" })).toBeUndefined();
  });

  it("TOPICS_GOAL_JUDGE_MODEL replaces the built-in pick; blank means unset", () => {
    expect(goalJudgeModel("topics", { TOPICS_GOAL_JUDGE_MODEL: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
    expect(goalJudgeModel("topics", { TOPICS_GOAL_JUDGE_MODEL: "  " })).toBe("claude-haiku-5-5");
  });
});
