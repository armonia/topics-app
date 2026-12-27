/** Parity of `task-dispatcher-fallback.ts`: the move to another engine and the way back. */
import { describe, test } from "bun:test";
import type { Driver } from "../driver";
import { isFreeModelId } from "../../../shared/free-models";
import { taskModelSelection } from "../../../shared/task-coding-models";
import { newestClaudeId } from "../../../server/providers/native/model-catalog";
import { FAR, labels, same, type Scenario } from "./flow";

const HOUR = 3_600_000;
const SOON = Date.now() + 2 * HOUR;
const OPUS = "claude:opus";
const FREE = "openrouter:some/model:free";
const sonnet = newestClaudeId("sonnet");
const models = [OPUS, sonnet, "codex", "jcode", FREE, ""];
const script = (extra: Record<string, unknown> = {}) => ({
  sonnet,
  labels: labels(FAR, FAR + HOUR, FAR + 2 * HOUR),
  freeModels: Object.fromEntries(models.map((m) => [m, isFreeModelId(m)])),
  selections: Object.fromEntries(models.map((m) => [m, taskModelSelection(m || undefined)])),
  providers: { [OPUS]: "claude-code", [sonnet]: "claude-code", codex: "codex", jcode: "jcode", "": "claude-code" },
  ...extra,
});
const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, extra: { model: OPUS, modelEffort: "high", labels: [], ...extra } });
const hold = (untilMs: number) => ({ untilMs, sinceMs: 1, reason: "limit", window: "seven_day" });
const wall = (provider: "claude" | "codex" = "claude", untilMs = FAR, extra: Record<string, unknown> = {}) =>
  ({ op: "onWall", id: "c1", wait: { provider, untilMs, reason: "r", ...extra } });
const week = (utilization: number) => ({ fiveHour: null, sevenDay: { utilization, resetsAtMs: FAR + HOUR } });
const attempt = { id: "attempt-1", taskId: "c1", state: "delivered", branch: "board/old", commit: "0123456789abcdef", summary: "s".repeat(400) };
const session = { assignedTopicId: "abcdefgh-1", status: "in_progress", dispatchAttempts: 1 };
const move = { c1: { from: OPUS, engine: "claude", to: "codex", effort: "high" } };
const moved = (extra: Record<string, unknown> = {}) => card("c1", { model: "codex", ...extra });
const back = { op: "giveBack", ids: ["c1"] };

const s = (name: string, cards: Scenario["cards"], steps: Scenario["steps"], extra: Partial<Scenario> = {}): Scenario =>
  ({ name, cards, steps, ...extra, script: script(extra.script) });

const SCENARIOS: Scenario[] = [
  s("a short wall waits", [card("c1")], [wall("claude", SOON)]),
  s("a wall without an end waits", [card("c1")], [{ op: "onWall", id: "c1", wait: { provider: "claude", reason: "r" } }]),
  s("the early stop moves whatever its length", [card("c1")], [wall("claude", SOON, { brake: true })], { script: { labels: labels(SOON) } }),
  s("a free model never moves", [card("c1", { model: FREE })], [wall()]),
  s("claude spent: codex takes it", [card("c1")], [wall()]),
  s("codex spent: claude takes it", [card("c1", { model: "codex" })], [wall("codex")]),
  s("a card with no model", [card("c1", { model: null, modelEffort: null })], [wall()]),
  s("a bound session starts over with what it did", [card("c1", session)], [wall()], { attempts: [attempt] }),
  s("a bound session with no history", [card("c1", session)], [wall()]),
  s("an attempt with nothing to say", [card("c1", session)], [wall()], { attempts: [{ id: "attempt-1", taskId: "c1", state: "failed" }] }),
  s("every engine held: nothing", [card("c1")], [wall()], { holds: { codex: hold(FAR) }, script: { engineFree: { jcode: true } } }),
  s("jcode when codex is held", [card("c1")], [wall()], { holds: { codex: hold(FAR) }, script: { engineFree: { jcode: false } } }),
  s("jcode shares the Claude plan hold", [card("c1")], [wall()], { holds: { codex: hold(FAR), claude: hold(FAR) }, script: { engineFree: { jcode: false } } }),
  s("jcode that cannot be routed", [card("c1")], [wall()], { holds: { codex: hold(FAR) }, script: { engineFree: { jcode: false }, providers: {} } }),
  s("the board's order", [card("c1")], [wall()], { script: { fallbackOrder: ["jcode", "codex", "nope"], engineFree: { jcode: false } } }),
  s("an order of unknown names only", [card("c1")], [wall()], { script: { fallbackOrder: ["nope"] } }),
  s("low weekly quota is kept: reserved, said once", [card("c1", { model: "codex", priority: 1 })], [wall("codex"), wall("codex")], { planUsage: week(80) }),
  s("low quota still takes an urgent card", [card("c1", { model: "codex", priority: 4 })], [wall("codex")], { planUsage: week(80) }),
  s("low quota still takes a client card", [card("c1", { model: "codex" })], [wall("codex")], { planUsage: week(80), script: { clientCards: { c1: true } } }),
  s("quota just enough", [card("c1", { model: "codex" })], [wall("codex")], { planUsage: week(70) }),
  s("the model cannot be written", [card("c1")], [wall()], { script: { setModel: [{ message: "locked" }] } }),
  s("a second move keeps the first origin", [card("c1")], [wall(), wall("codex", FAR + HOUR)]),
  s("given back when the engine returns", [moved()], [back, back], { moves: move }),
  s("not given back while held", [moved()], [back], { moves: move, holds: { claude: hold(FAR) } }),
  s("held by the board's own wall", [moved()], [back], { moves: move, holds: { "claude-board": hold(FAR) } }),
  s("changed by hand: the way back is forgotten", [card("c1", { model: "jcode" })], [back, back], { moves: move }),
  s("a card with no move", [card("c1")], [back]),
  s("a refused write is retried", [moved()], [back, back], { moves: move, script: { setModel: [{ message: "locked" }] } }),
  s("move then hold lifts", [card("c1", { status: "todo" })], [{ op: "setHold", key: "claude", hold: hold(FAR) }, wall(), back, { op: "clearHold", key: "claude" }, back]),
];

export function fallbackCases(driver: Driver): void {
  describe("engine fallback", () => {
    for (const scenario of SCENARIOS) test(scenario.name, async () => { await same(driver, scenario); });
  });
}
