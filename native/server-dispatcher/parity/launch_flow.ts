/** Parity of `task-dispatcher-launch.ts`: from a claimed card to its turn and what follows. */
import { describe, test } from "bun:test";
import { reusedSessionRouteConflict, reusedSessionRouting, taskModelMatchesSession } from "../../../shared/task-coding-models";
import type { Driver } from "../driver";
import { classified, endsTable, FAR, labels, LAUNCH_SETTINGS, same, type Scenario } from "./flow";

const END = { end: "end_turn" };
const MAX = { end: "max_tokens" };
const CUT = { end: "cancelled", cause: "wall-clock", detail: "too long" };
const boom = classified("boom");
const ends = endsTable([END, MAX, CUT, ...Object.values(boom) as object[] as Array<Record<string, unknown>>]);
const card = (extra: Record<string, unknown> = {}, id = "c1") => ({ id, extra: { status: "in_progress", dispatchAttempts: 1, labels: [], ...extra } });
const s = (name: string, extra: Partial<Scenario> = {}, settings: Record<string, unknown> = {}, cards: Scenario["cards"] = [card()], steps?: Scenario["steps"]): Scenario => ({
  name, cards, ...extra,
  steps: steps ?? [{ op: "launch", id: "c1", settings: { ...LAUNCH_SETTINGS, ...settings } }],
  script: { ends, classify: boom, deleteWorktree: true, worktreeBranch: true, turns: [turn()], ...extra.script },
});
/** The agent works, then the card stands where `patch` leaves it. */
function turn(end: object = END, patch?: Record<string, unknown>, said?: string) {
  return { taskId: "c1", end, ...(patch ? { card: patch } : {}), ...(said ? { comments: [{ author: "agent", kind: "comment", content: said, createdAt: "2026-06-01T00:00:00.000Z" }] } : {}) };
}
const delivered = () => turn(END, { status: "review" }, "Done.");
const fail = (message: string, extra: Record<string, unknown> = {}) => ({ message, ...extra });
const refusal = { name: "WorktreeRefusalError", message: "not a git repository" };
const unavailable = fail("model x is not available", { code: "task_model_unavailable" });
const pending = fail("catalog still loading", { code: "task_provider_pending" });
const hold = { untilMs: FAR, sinceMs: 1, reason: "limit", window: "seven_day" };
const attempt = (idx: number, extra: Record<string, unknown> = {}) =>
  ({ id: `attempt-${idx}`, taskId: "c1", idx, state: "delivered", worktreeId: `wt-old-${idx}`, branch: `board/old-${idx}`, topicId: `0000000${idx}-topic`, ...extra });
const stats = { commit: "abc", filesChanged: 1, insertions: 2, deletions: 0 };
const TOPIC = "abcdefgh-1";

/** A card that rides its blocker's session, with what the real gate says of the pair. */
function reuse(name: string, session: Record<string, unknown>, model: string | null, stored: boolean | undefined, extraScript: Record<string, unknown> = {}): Scenario {
  const blocker = card({ status: "done", assignedTopicId: TOPIC }, "b");
  const value = model ?? undefined;
  return s(name, {
    script: {
      topicModels: { [TOPIC]: session },
      reuse: {
        matches: taskModelMatchesSession(value, session, stored),
        conflict: reusedSessionRouteConflict(value, session, stored),
        routing: reusedSessionRouting(value, session, stored),
      },
      ...extraScript,
    },
  }, { topicsRouting: stored }, [card({ reuseBlockerContext: true, blockedByTaskId: "b", model }), blocker]);
}

const SCENARIOS: Scenario[] = [
  s("worktree, topic, turn, delivery", { script: { turns: [delivered()], attemptStats: { "wt-1": stats }, preview: true } }),
  s("the turn ends short of review", { script: { turns: [turn(MAX)] } }),
  s("cut by the clock: a failed attempt", { script: { turns: [turn(CUT)] } }),
  s("the turn throws", { script: { turns: [{ taskId: "c1", throw: fail("boom") }] } }),
  s("requeued by the turn: the worktree goes", { script: { turns: [turn(END, { status: "todo", assignedTopicId: null })] } }),
  s("usage, last words and stats", {
    script: {
      turns: [delivered()], attemptStats: { "wt-1": stats }, lastAgentText: { "topic:00000001": { text: " ok ", id: "m1" } },
      usage: { "topic:00000001": [{ billableTokens: 10, cacheReadTokens: 0 }, { billableTokens: 900, cacheReadTokens: 50 }] },
    },
  }),
  s("in place, no worktree", { script: { turns: [delivered()] } }, { useWorktree: false }),
  s("mcp inherited, short clocks", {}, { mcp: "inherit", timeoutMin: 0, idleMin: 0 }),
  s("worktree wanted, none possible", { script: { noWorktrees: true } }),
  s("worktree wanted, no store", {}, {}, [card()], [{ op: "launch", id: "c1", settings: LAUNCH_SETTINGS, resolved: { projectStoreId: null } }]),
  s("no card", {}, {}, [card()], [{ op: "launch", id: "ghost", settings: LAUNCH_SETTINGS }]),
  s("a live attempt refuses a second", { attempts: [attempt(1, { state: "running" })], script: { busy: { "topic:00000001": true } } }),
  s("a stale running attempt is closed", { attempts: [attempt(1, { state: "running" })] }),
  s("unknown agent", {}, {}, [card({ agentId: "nobody" })]),
  s("registry agent runs in its workspace", { script: { agentWorkspace: { bob: "/agents/bob" }, turns: [delivered()] } }, {}, [card({ agentId: "bob" })]),
  s("catch-all folder", { script: { catchAllPath: "/repo" } }, { useWorktree: false }),
  s("a held provider defers", { holds: { claude: hold }, script: { labels: labels(FAR) } }),
  s("pinned model gone: board automatic", { script: { pinnedMissing: { "claude-opus": true } } }, {}, [card({ model: "claude-code:claude-opus" })]),
  s("pinned model gone, classifier picks", { script: { pinnedMissing: { "claude-opus": true }, pick: { provider: "codex", model: "gpt", effort: "low", weight: null } } }, { effort: "auto" }, [card({ model: "claude-code:claude-opus" })]),
  s("a concrete model keeps its paired effort", {}, { effort: "auto" }, [card({ model: "claude-code:claude-opus", modelEffort: "high" })]),
  s("the board model", {}, { model: "claude-sonnet" }),
  s("the classifier picks and it is saved", { script: { pick: { provider: "codex", model: "gpt", effort: "high", weight: "light" } } }, { effort: "auto" }),
  s("the classifier avoids the provider that came back empty", {
    comments: { c1: [{ author: "system", kind: "service", content: "Il provider non ha prodotto nulla: nessun commit e nessun file toccato (giro 1/2). Non va in review: torna in coda e riparte su un altro provider, se ce n'è uno libero (evito codex)." }] },
    script: { pick: { model: "gpt", provider: "claude-code" } },
  }),
  s("the classifier says heavy while another runs", { script: { pick: { model: "big", provider: "codex", weight: "heavy" } } }, {}, [card(), card({}, "c2")]),
  s("the classifier fails", { script: { pick: { throw: fail("boom") } } }),
  s("worktree throws: requeued", { script: { createWorktree: [fail("boom")] } }),
  s("worktree throws, budget spent: parked", { script: { createWorktree: [fail("boom")] } }, {}, [card({ dispatchAttempts: 2 })]),
  s("base branch not on origin stays in todo", { script: { createWorktree: [fail("base branch 'dev' is not on origin")] } }, {}, [card({ dispatchAttempts: 2, baseBranch: "dev" })]),
  s("worktree refused: parked blocked", { script: { createWorktree: [refusal] } }),
  s("model unavailable: parked blocked", { script: { createTopic: [unavailable] } }),
  s("catalog pending: queued back", { script: { createTopic: [pending], worktreeHasWork: false } }),
  s("topic fails with a long message", { script: { createTopic: [fail(`  ${"word ".repeat(200)}`)], worktreeHasWork: true } }),
  s("topic fails with an empty message", { script: { createTopic: [fail("")] } }),
  s("topic fails after the attempt was born", { script: { turns: [], attemptCreate: [fail("locked")], createTopic: [] } }),
  s("attempt store refuses: the launch goes on", { script: { attemptCreate: [fail("locked")], turns: [delivered()] } }),
  s("the model cannot be saved: the attempt closes", { script: { setModel: [fail("locked")], pick: { model: "gpt", provider: "codex" } } }),
  s("a second attempt resumes the branch", { attempts: [attempt(1)], script: { turns: [delivered()] } }),
  ...([
    ["reused, clean", { base: "main" }],
    ["reused, dirty", { base: "main", uncommitted: [" M a.ts", "?? b"] }],
    ["interrupted rebase", { base: "main", pendingOp: "rebase" }],
    ["already landed", { base: "main", landed: true }],
    ["landed with leftovers", { base: "main", landed: true, uncommitted: ["x"], worktreePath: "/w" }],
    ["unknown base", { base: null }],
    ["another base", { base: "dev" }],
    ["checks failed", { base: "main", error: "git status failed" }],
    ["checks throw", { throw: { message: "git" } }],
    ["folder gone, nothing to revive", { base: "main", worktreeGone: true }],
  ] as const).map(([name, probe]) => s(`carry: ${name}`, { attempts: [attempt(1)], script: { probe, turns: [delivered()] } })),
  s("carry: folder gone, branch revived", { attempts: [attempt(1)], script: { probe: { base: "main", worktreeGone: true }, revive: { worktreeId: "wt-r", mergeConflict: [] }, turns: [delivered()] } }),
  s("carry: revived with a merge conflict", { attempts: [attempt(1)], script: { probe: { base: "main", worktreeGone: true }, revive: { worktreeId: "wt-r", mergeConflict: ["a.ts", "b.ts"] } } }),
  s("carry: revive fails", { attempts: [attempt(1)], script: { probe: { base: "main", worktreeGone: true }, revive: { throw: { message: "no" } } } }),
  s("carry: a land is queued", { attempts: [attempt(1)], script: { probe: { base: "main" } } }, {}, [card({ landIntent: "queued" })]),
  s("carry: the card already landed", { attempts: [attempt(1)], script: { probe: { base: "main" } } }, {}, [card({ landingState: "landed" })]),
  s("carry: a discarded attempt is not resumed", { attempts: [attempt(1, { state: "discarded" })], script: { probe: { base: "main" } } }),
  s("carry: a reused worktree survives a hold", { attempts: [attempt(1)], holds: { claude: hold }, script: { probe: { base: "main" }, labels: labels(FAR) } }),
  s("delegated: a policy with no duration and no effort", { script: { delegated: { c1: { id: "cap" } }, delegatedPhase: FAR, abortTurn: true, turns: [delivered()] } }),
  s("delegated: the deadline already passed", { script: { delegated: { c1: { id: "cap", maxDurationMinutes: 30, model: "claude-opus", effort: "low" } }, delegatedPhase: 1, abortTurn: true, classify: classified("delegated_duration_expired"), ends: endsTable(Object.values(classified("delegated_duration_expired")) as object[] as Array<Record<string, unknown>>) } }),
  s("setup output in the note", { script: { setupResult: { "wt-1": { status: "failed", exitCode: 2, output: ["a `b`", "c"] } } } }),
  s("setup timed out", { script: { setupResult: { "wt-1": { status: "timed-out", exitCode: null, output: [] } } } }),
  s("delegated: deadline, phases", { script: { delegated: { c1: { id: "cap", maxDurationMinutes: 30, model: "claude-opus", effort: "low" } }, delegatedPhase: FAR, abortTurn: true, turns: [delivered()] } }, {}, [card({ delegatedStartCapabilityId: "cap" })]),
  s("delegated: capability no longer matches", { script: { delegated: { c1: { id: "other" } } } }, {}, [card({ delegatedStartCapabilityId: "cap" })]),
  s("delegated: nothing can abort", { script: { delegated: { c1: { id: "cap", maxDurationMinutes: 30, model: "claude-opus", effort: "low" } } } }),
  s("delegated: the phase cannot be written", { script: { delegated: { c1: { id: "cap", maxDurationMinutes: 30, model: "claude-opus", effort: "low" } }, abortTurn: true, delegatedPhase: { throw: fail("db") } } }),
  s("delegated: parked at the end", { script: { delegated: { c1: { id: "cap", maxDurationMinutes: 30, model: "claude-opus", effort: "low" } }, abortTurn: true, delegatedPhase: FAR, turns: [turn(MAX)] } }),
  reuse("reuse: same session", { provider: "claude-code", model: "claude-opus", topicsRouting: false }, null, undefined),
  reuse("reuse: an old session gets its switch written", { provider: "claude-code", model: "m" }, null, undefined),
  reuse("reuse: a session without a switch gets one", { provider: "claude-code", model: "m" }, null, true),
  reuse("reuse: another model is refused", { provider: "claude-code", model: "a", topicsRouting: false }, "claude-code:b", undefined),
  reuse("reuse: the switch differs", { provider: "claude-code", model: "a", topicsRouting: false }, null, true),
  reuse("reuse: not a coding session", { provider: "claude", model: "a", topicsRouting: false }, null, undefined),
  reuse("reuse: the engine against a direct pin", { provider: "topics", model: "a", topicsRouting: false }, "claude-code:a", false),
];

export function launchFlowCases(driver: Driver): void {
  describe("launch flow", () => {
    for (const scenario of SCENARIOS) test(scenario.name, async () => { await same(driver, scenario); });
  });
}
