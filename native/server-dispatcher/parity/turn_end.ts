/** Parity of `task-dispatcher-turn-end.ts`. */
import { describe, test } from "bun:test";
import type { Driver } from "../driver";
import { endsTable, same, type Scenario } from "./flow";
import { bunShared } from "../../bun-shared";

const { cardAnswerLines } = bunShared(import.meta.path, "open-questions");

const END = { end: "end_turn" };
const MAX = { end: "max_tokens" };
const REFUSAL = { end: "refusal" };
const ERROR = { end: "error", cause: "provider-error", detail: "API 500" };
const DIED = { end: "error", cause: "process-died" };
const STOP = { end: "cancelled", cause: "user" };
const BUSY = { end: "cancelled", cause: "turn-in-flight" };
const ends = endsTable([END, MAX, REFUSAL, ERROR, DIED, STOP, BUSY]);

const TOPIC = "abcdefgh-1";
const running = (extra: Record<string, unknown> = {}) => ({ id: "c1", extra: { status: "in_progress", assignedTopicId: TOPIC, dispatchAttempts: 1, labels: [], ...extra } });
const review = (extra: Record<string, unknown> = {}) => ({ id: "c1", extra: { status: "review", assignedTopicId: TOPIC, dispatchAttempts: 1, labels: [], ...extra } });
const note = (content: string, extra: Record<string, unknown> = {}) => ({ author: "agent", kind: "comment", content, createdAt: "2026-01-02T00:00:00.000Z", ...extra });
const turnEnd = (end?: object, extra: Record<string, unknown> = {}) => ({ op: "turnEnd", id: "c1", turnMs: 5, end, ...extra });

const OWED = [{ id: "q1", question: "Warm or cool?", answer: 'Cool "grey"\nwith è', commentId: "aaaaaaaa-1" }, { id: "q2", question: "Which size?", answer: "Big", commentId: "bbbbbbbb-2" }];

/** The reopening note says when the owed answer was queued: the time of the run. */
const maskOwedClock = (out: unknown) => {
  const mask = (v: any): void => {
    for (const [key, x] of Object.entries(v)) {
      if (typeof x === "string") v[key] = x.replace(/\(\d\d:\d\d «/g, "(HH:MM «");
      else if (x && typeof x === "object") mask(x);
    }
  };
  mask(out);
};

const s = (name: string, card: Scenario["cards"][number], steps: Scenario["steps"], extra: Partial<Scenario> = {}): Scenario =>
  ({ name, cards: [card], steps, ...extra, script: { ends, ...extra.script } });

const SCENARIOS: Scenario[] = [
  s("no card", running(), [{ op: "turnEnd", id: "ghost" }]),
  s("delivered with a statement", review(), [turnEnd(END)], { comments: { c1: [note("Done.")] }, script: { preview: true } }),
  s("delivered with a question", review(), [turnEnd(END)], { comments: { c1: [note("Which one?")] } }),
  s("delivered mute, no preview wired", review(), [turnEnd()]),
  s("a declared wait keeps its chip", { id: "c1", extra: { status: "todo", dispatchState: "waiting" } }, [turnEnd(STOP)]),
  s("stopped keeps its chip", { id: "c1", extra: { status: "backlog", dispatchState: "stopped" } }, [turnEnd(STOP)]),
  s("waited out keeps its chip", { id: "c1", extra: { status: "backlog", dispatchState: "waited_out" } }, [turnEnd(ERROR)]),
  s("moved by hand, failed", { id: "c1", extra: { status: "backlog", dispatchState: "working" } }, [turnEnd(ERROR)]),
  s("moved by hand, closed", { id: "c1", extra: { status: "backlog", dispatchState: "working" } }, [turnEnd(END)]),
  s("moved by hand, stopped by the person", { id: "c1", extra: { status: "todo", dispatchState: "working" } }, [turnEnd(STOP)]),
  s("done card after a failure", { id: "c1", extra: { status: "done", dispatchState: "working" } }, [turnEnd(ERROR)]),
  s("cut mid work: resumes and is charged", running(), [turnEnd(MAX)]),
  s("provider error: free twice, then charged", running({ dispatchAttempts: 0 }), [turnEnd(ERROR), turnEnd(ERROR), turnEnd(ERROR)], { settings: { dispatchRetryCap: 5 } }),
  s("turn in flight waits", running(), [turnEnd(BUSY, { turnMs: 999_999 })]),
  s("a user stop costs nothing", running(), [turnEnd(STOP)]),
  s("budget spent, nothing produced", running({ dispatchAttempts: 2 }), [turnEnd(MAX)]),
  s("budget spent, fresh agent comment", running({ dispatchAttempts: 2 }), [turnEnd(MAX)], { comments: { c1: [note("Half way.")] } }),
  s("budget spent, a stale comment only", running({ dispatchAttempts: 2 }), [turnEnd(MAX)], {
    comments: { c1: [note("Old.", { createdAt: "2026-01-01T00:00:00.000Z" }), { author: "system", kind: "status", content: "todo→in_progress", createdAt: "2026-01-02T00:00:00.000Z" }] },
  }),
  s("budget spent, last words recovered", running({ dispatchAttempts: 2 }), [turnEnd(MAX)], {
    script: { lastAgentText: { "topic:abcdefgh": { text: "  I was at the tests  ", id: "m-9" } }, preview: true, captureDelivery: { c1: { deliveryBranch: "board/x", deliveryFilesChanged: 3 } } },
  }),
  s("budget spent, uncommitted work", running({ dispatchAttempts: 2 }), [turnEnd(MAX)], {
    comments: { c1: [note("Half.")] }, script: { uncommitted: { c1: ["a", "b", "c", "d", "e", "f", "g"] } },
  }),
  s("budget spent, clean worktree", running({ dispatchAttempts: 2 }), [turnEnd(MAX)], { comments: { c1: [note("Half.")] }, script: { uncommitted: { c1: [] } } }),
  s("a refusal goes to the person at once", running(), [turnEnd(REFUSAL)]),
  s("a refusal without a session", running({ assignedTopicId: null }), [turnEnd(REFUSAL)]),
  s("visible card captures before delivery", running({ dispatchAttempts: 2, labels: [{ label: "visibile" }], previewImage: "/x/sheet.svg" }), [turnEnd(MAX)], {
    comments: { c1: [note("Look.")] }, script: { preview: true },
  }),
  s("process died counts", running({ dispatchAttempts: 2 }), [turnEnd(DIED)]),
  s("error in review, empty: back to the queue", review(), [turnEnd(ERROR)], {
    comments: { c1: [note("Done.")] }, script: { topicModels: { [TOPIC]: { provider: "codex", model: "x" } } },
  }),
  s("error in review, empty twice: parked", review(), [turnEnd(ERROR), { op: "cardPatch", id: "c1", patch: { status: "review" } }, turnEnd(ERROR)]),
  s("error in review with files", review({ deliveryFilesChanged: 2 }), [turnEnd(ERROR)], { comments: { c1: [note("Done.")] } }),
  s("error in review with a dirty worktree", review(), [turnEnd(ERROR)], { script: { uncommitted: { c1: ["a.ts"] } } }),
  s("error in review, asked a question", review(), [turnEnd(ERROR)], { comments: { c1: [note("Which?")] } }),
  s("died in review is just delivered", review(), [turnEnd(DIED)]),
  s("late message on a delivery stays in the thread", review(), [{ op: "pending", id: "c1", messages: [{ text: "and also", at: 0, commentIds: ["m1"] }] }, turnEnd(END)], {
    comments: { c1: [note("Done.")] },
  }),
  s("late message answers a question", review(), [{ op: "pending", id: "c1", messages: [{ text: "x".repeat(300), at: 0, commentIds: [] }, { text: "  blue  ", at: 3_600_000, commentIds: ["m2"] }] }, turnEnd(END)], {
    comments: { c1: [note("Blue?")] }, script: { turns: [] },
  }),
  ...[
    { name: "an answer read during the turn", reads: [cardAnswerLines(OWED).join("\n")] },
    { name: "one of two answers read", reads: [cardAnswerLines(OWED.slice(1)).join("\n")] },
    { name: "an answer read by half", reads: [cardAnswerLines(OWED).join("\n").slice(0, -1), "no answers"] },
    { name: "an answer read where a long result is cut", reads: ["è".repeat(19_990) + cardAnswerLines(OWED).join("\n")] },
    { name: "answers nobody read", reads: [] },
  ].flatMap(({ name, reads }) => [review(), running()].flatMap((card, i) => [turnEnd(END), turnEnd(), turnEnd(MAX)].map((step, j) =>
    s(`${name}, ${["in review", "at work"][i]}, end ${j}`, card, [step], {
      comments: { c1: [note("Done.")] }, script: { turns: [], owed: { c1: { text: "Cool\nBig", commentIds: ["m1"], answers: OWED } }, taskReads: { "topic:abcdefgh": reads } },
      strip: maskOwedClock,
    })))),
  s("message buffered while in progress", running(), [{ op: "pending", id: "c1", messages: [{ text: "go on", at: 0, commentIds: [] }] }, turnEnd(END)]),
  s("message buffered on a requeued card", { id: "c1", extra: { status: "todo", assignedTopicId: TOPIC } }, [{ op: "pending", id: "c1", messages: [{ text: "go on", at: 0, commentIds: [] }] }, turnEnd(END)]),
  s("after a command wait no second wait", running(), [turnEnd(MAX, { after: true })]),
  s("stranded review chip", review({ dispatchState: "queued" }), [{ op: "settleStranded", id: "c1" }], { comments: { c1: [note("Done.")] } }),
  s("stranded chip left to the live turn", review({ dispatchState: "working" }), [{ op: "flight", id: "c1", session: "topic:abcdefgh" }, { op: "settleStranded", id: "c1" }]),
  s("short turn waits the backoff", running(), [turnEnd(MAX, { turnMs: 1 })]),
  s("a long turn resumes at once", running(), [turnEnd(MAX, { turnMs: 120_000 })]),
  s("zero backoff resumes at once", running(), [turnEnd(ERROR)], { script: { retryBackoffMs: 0 } }),
];

export function turnEndCases(driver: Driver): void {
  describe("turn end", () => {
    for (const scenario of SCENARIOS) test(scenario.name, async () => { await same(driver, scenario); });
  });
}
