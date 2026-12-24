/** Parity of `task-dispatcher-fanout.ts`: several attempts at one card. */
import { describe, test } from "bun:test";
import type { Driver } from "../driver";
import { classified, endsTable, FAR, labels, LAUNCH_SETTINGS, same, type Scenario } from "./flow";

const END = { end: "end_turn" };
const MAX = { end: "max_tokens" };
const boom = classified("boom");
const ends = endsTable([END, MAX, ...Object.values(boom) as object[] as Array<Record<string, unknown>>]);
const card = (extra: Record<string, unknown> = {}) => ({ id: "c1", extra: { status: "in_progress", dispatchAttempts: 1, labels: [], ...extra } });
const s = (name: string, steps: Scenario["steps"], extra: Partial<Scenario> = {}, cards: Scenario["cards"] = [card()]): Scenario =>
  ({ name, cards, steps, ...extra, script: { ends, classify: boom, deleteWorktree: true, worktreeBranch: true, ...extra.script } });
const fan = (n: number, settings: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  ({ op: "fanout", id: "c1", n, settings: { ...LAUNCH_SETTINGS, ...settings }, ...extra });
const turns = (...ends_: object[]) => ends_.map((end) => ({ taskId: "c1", end }));
const work = (n: number) => ({ commit: `commit${n}`, filesChanged: n, insertions: 10 * n, deletions: n });
const stats = (...ids: number[]) => Object.fromEntries(ids.map((i) => [`wt-${i}`, work(i)]));
const model = { code: "task_model_unavailable", message: "model x is not available" };
const pending = { code: "task_provider_pending", message: "catalog still loading" };
const refusal = { name: "WorktreeRefusalError", message: "not a git repository" };
const row = (idx: number, extra: Record<string, unknown> = {}) =>
  ({ id: `attempt-${idx}`, taskId: "c1", idx, state: "running", worktreeId: `wt-old-${idx}`, topicId: `0000000${idx}-topic`, ...extra });

const SCENARIOS: Scenario[] = [
  s("two deliver", [fan(2)], { script: { turns: turns(END, END), attemptStats: stats(1, 2) } }),
  s("three, one timed out, one empty", [fan(3)], { script: { turns: turns(END, MAX, END), attemptStats: stats(1, 2) } }),
  s("nobody worked: requeued", [fan(2)], { script: { turns: turns(END, END), attemptStats: {} } }, [card()]),
  s("nobody worked, budget spent: parked", [fan(2)], { script: { turns: turns(MAX, MAX) } }, [card({ dispatchAttempts: 2 })]),
  s("one attempt, one noun", [fan(1)], { script: { turns: turns(END) } }, [card({ dispatchAttempts: 2 })]),
  s("usage and last words", [fan(2)], {
    script: {
      turns: turns(END, END), attemptStats: stats(1, 2),
      lastAgentText: { "topic:00000001": { text: " did it ", id: "m1" } },
      usage: { "topic:00000001": [{ billableTokens: 10, cacheReadTokens: 0 }, { billableTokens: 500, cacheReadTokens: 7 }] },
    },
  }),
  s("unreadable stats", [fan(2)], { script: { turns: turns(END, END), attemptStats: { "wt-1": { throw: { message: "git" } }, "wt-2": work(2) } } }),
  s("a turn that throws", [fan(2)], { script: { turns: [{ taskId: "c1", throw: { message: "boom" } }, { taskId: "c1", end: END }], attemptStats: stats(1, 2) } }),
  s("every worktree refused: parked blocked", [fan(2)], { script: { createWorktree: [refusal, refusal] } }),
  s("one worktree refused, the sibling runs", [fan(2)], { script: { createWorktree: [refusal], turns: turns(END), attemptStats: stats(1) } }),
  s("model unavailable for all", [fan(2)], { script: { createTopic: [model, model], worktreeHasWork: false } }),
  s("catalog pending for all: queued back", [fan(2)], { script: { createTopic: [pending, pending], worktreeHasWork: false } }),
  s("a worktree with work is left alone", [fan(2)], { script: { createTopic: [pending, pending], worktreeHasWork: true } }),
  s("work that cannot be checked is kept", [fan(2)], { script: { createTopic: [pending, pending], worktreeHasWork: { message: "git" } } }),
  s("topic creation fails", [fan(2)], { script: { createTopic: [{ message: "boom" }, { message: "boom" }] } }),
  s("attempt store refuses", [fan(2)], { script: { attemptCreate: [{ message: "locked" }, { message: "locked" }] } }),
  s("attempt store refuses, budget spent", [fan(2)], { script: { attemptCreate: [{ message: "locked" }, { message: "locked" }] } }, [card({ dispatchAttempts: 2 })]),
  s("a held provider before the start", [fan(2)], { holds: { claude: { untilMs: FAR, sinceMs: 1, reason: "limit", window: "seven_day" } }, script: { labels: labels(FAR) } }),
  s("a concrete model, board effort auto", [fan(2, { effort: "auto" })], { script: { turns: turns(END, END), attemptStats: stats(1, 2) } }, [card({ model: "codex", modelEffort: "high" })]),
  s("the classifier picks", [fan(2, { effort: "auto" })], { script: { turns: turns(END, END), attemptStats: stats(1, 2), pick: { provider: "codex", model: "gpt", effort: "low", weight: null } } }),
  s("the classifier says heavy", [fan(2)], { script: { pick: { provider: null, model: "big", effort: "high", weight: "heavy" } } }),
  s("the classifier fails", [fan(2)], { script: { pick: { throw: { message: "boom" } } } }),
  s("an old round is pruned, the winner stays", [fan(2)], { attempts: [row(1, { state: "selected" }), row(2, { state: "failed" })], script: { turns: turns(END, END), attemptStats: stats(1, 2) } }),
  s("unknown card", [{ op: "fanout", id: "ghost", n: 2, settings: LAUNCH_SETTINGS }]),
  s("restart with commits: delivered", [{ op: "orphan", id: "c1" }], { attempts: [row(1), row(2)], script: { attemptStats: { "wt-old-1": work(1) } } }),
  s("restart with nothing: queued, attempt refunded", [{ op: "orphan", id: "c1" }], { attempts: [row(1), row(2, { worktreeId: null, topicId: null })] }),
  s("restart with nothing on a spent budget", [{ op: "orphan", id: "c1" }], { attempts: [row(1)] }, [card({ dispatchAttempts: 2 })]),
];

export function fanoutCases(driver: Driver): void {
  describe("fan-out", () => {
    for (const scenario of SCENARIOS) test(scenario.name, async () => { await same(driver, scenario); });
  });
}
