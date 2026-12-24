/** Parity of `task-dispatcher-usage.ts`: the ledger, the live ticker, the machine note. */
import { describe, test } from "bun:test";
import { calculateCostWithCache, modelPrice } from "../../../server/usage/pricing";
import type { Driver } from "../driver";
import { endsTable, same, type Scenario } from "./flow";

const PRICED = "claude-sonnet-4-5";
if (!modelPrice(PRICED)) throw new Error(`${PRICED} has no price: the priced cases would test nothing`);
/** Dollars per token of each share, read from the real price list. */
const probe = (part: Record<string, number>) => calculateCostWithCache({ model: PRICED, freshInputTokens: 0, outputTokens: 0, ...part }) / 1000;
const rates = {
  [PRICED]: {
    input: probe({ freshInputTokens: 1000 }), output: probe({ outputTokens: 1000 }), write: probe({ cacheCreationTokens: 1000 }),
    write1h: probe({ cacheCreation1hTokens: 1000 }), read: probe({ cacheReadTokens: 1000 }),
  },
};

const reading = (n: number, extra: Record<string, unknown> = {}) => ({
  inputTokens: n, outputTokens: n, cacheReadTokens: n * 3, cacheWriteTokens: n, cacheWrite1hTokens: Math.floor(n / 2),
  billableTokens: n * 2, totalTokens: n * 6, ...extra,
});
const A = "topic:aaaaaaaa";
const B = "topic:bbbbbbbb";
const card = (id: string, extra: Record<string, unknown> = {}) => ({ id, extra: { labels: [], ...extra } });
const s = (name: string, cards: Scenario["cards"], steps: Scenario["steps"], extra: Partial<Scenario> = {}): Scenario =>
  ({ name, cards, steps, ...extra, script: { rates, ...extra.script } });
const anchor = (id: string, session = A, model: string | null = null) => ({ op: "anchor", id, session, model });
const book = (id: string, session = A, model: string | null = null) => ({ op: "book", id, session, model });
const usage = (a: object[], b: object[] = []) => ({ usage: { [A]: a, [B]: b } });
const end = { end: "error", cause: "provider-error", detail: "API 500" };
const frame = (marks: number, text = "c1", priorityAuto = false) => ({ text, priorityAuto, marks });

const SCENARIOS: Scenario[] = [
  s("unpriced model: tokens, no cents", [card("c1", { agentTokens: 100, agentCacheReadTokens: 5, agentCostCents: 7 })],
    [anchor("c1", A, "mystery"), book("c1", A, "mystery"), book("c1", A, "mystery")], { script: usage([reading(1000), reading(40_000)]) }),
  s("priced model: cents from the components", [card("c1")], [anchor("c1", A, PRICED), book("c1", A, PRICED)], { script: usage([reading(1000), reading(50_000)]) }),
  s("cost already priced by the reader", [card("c1")], [anchor("c1", A, PRICED), book("c1", A, PRICED)],
    { script: usage([reading(1000, { costUsd: 0.25 }), reading(9000, { costUsd: 1.5 })]) }),
  s("a regressing reading never subtracts", [card("c1")], [anchor("c1"), book("c1"), book("c1")], { script: usage([reading(100), reading(900), reading(50)]) }),
  s("two sessions add up", [card("c1", { agentTokens: 10 })], [anchor("c1", A), anchor("c1", B, PRICED), book("c1", A), book("c1", B)],
    { script: usage([reading(100), reading(500)], [reading(1000), reading(3000)]) }),
  s("model of the card when the path has none", [card("c1", { model: PRICED })], [anchor("c1"), book("c1")], { script: usage([reading(100), reading(5000)]) }),
  s("the model arrives after the anchor", [card("c1")], [anchor("c1"), book("c1", A, PRICED), book("c1", A, "other")], { script: usage([reading(100), reading(5000), reading(9000)]) }),
  s("unreadable transcript moves nothing", [card("c1")], [anchor("c1"), book("c1")], { script: usage([]) }),
  s("a reading that throws", [card("c1")], [anchor("c1"), book("c1")], { script: usage([{ throw: { message: "gone" } }]) }),
  s("no reader at all", [card("c1")], [anchor("c1"), book("c1")]),
  s("no session key", [card("c1")], [anchor("c1", ""), book("c1", "")], { script: usage([reading(1)]) }),
  s("unknown card", [card("c1")], [anchor("ghost"), book("ghost")], { script: usage([reading(1)]) }),
  s("forget anchors again on the card's totals", [card("c1", { agentTokens: 5 })], [anchor("c1"), book("c1"), { op: "forget", id: "c1" }, book("c1"), book("c1")],
    { script: usage([reading(100), reading(400), reading(400), reading(700)]) }),
  s("turn time", [card("c1", { agentMs: 1000 })], [{ op: "recordMs", id: "c1", ago: 90_000 }]),
  s("turn time of a card that is gone", [card("c1")], [{ op: "recordMs", id: "ghost", ago: 1 }]),
  s("live turn: start, a tool, end", [card("c1", { agentTokens: 10, agentMs: 500 })], [{ op: "startLive", id: "c1", session: A, model: PRICED }, { op: "endLive", id: "c1" }, { op: "endLive", id: "c1" }],
    { script: { ...usage([reading(100), reading(300)]), activity: { [A]: { name: "Bash", input: { command: "  bun   test\n" }, since: 5 } } } }),
  ...[["Edit", { file_path: "/a/b.ts" }], ["Grep", { pattern: "x".repeat(300) }], ["Task", { prompt: "do" }], ["mcp", { other: "v" }], ["mcp", "plain"], ["mcp", { n: 1 }], ["", { command: "x" }]].map(([name, input], i) =>
    s(`live tool ${i}`, [card("c1")], [{ op: "startLive", id: "c1", session: A }], { script: { activity: { [A]: { name, input, since: 1 } } } })),
  s("triage until the agent marks the card", [card("c1"), card("c2")], [{ op: "startLive", id: "c1", session: A }, { op: "startLive", id: "c2", session: B }],
    { script: { frames: { c1: [frame(0), frame(0), frame(1)] } } }),
  s("triage until the title changes", [card("c1"), card("c2")], [{ op: "startLive", id: "c1", session: A }, { op: "startLive", id: "c2", session: B }],
    { script: { frames: { c1: [frame(0), frame(0), frame(0, "new title")] } } }),
  s("retry wait", [card("c1", { agentTokens: 9, agentMs: 3, model: "m" })], [{ op: "retryWait", id: "c1", wait: { at: 123, attempt: 1, cap: 2, free: true, end } }],
    { script: { ends: endsTable([end]) } }),
  s("no machine block", [card("c1")], [{ op: "machineBlock", id: "c1" }]),
  s("floor block", [card("c1")], [{ op: "machineBlock", id: "c1" }], { script: { floor: { reason: "Memoria quasi finita: 2 GB", kind: "memory", memoryFirstCardExempt: false } } }),
  s("day spend block", [card("c1")], [{ op: "machineBlock", id: "c1" }], { script: { caps: { perTaskCents: 0, perDayCents: 100 }, spend: { cents24h: 500, centsTotal: 500, unpricedCostTokens24h: 0, unpricedCostTokensTotal: 0 } } }),
  s("note a block once, again when it changes", [card("c1", { status: "todo" })], [
    { op: "noteBlock", id: "c1", key: "spend", reason: "r1" }, { op: "noteBlock", id: "c1", key: "spend", reason: "r2" }, { op: "noteBlock", id: "c1", key: "pressure", reason: "r3" },
  ]),
];

export function usageCases(driver: Driver): void {
  describe("usage ledger", () => {
    for (const scenario of SCENARIOS) test(scenario.name, async () => { await same(driver, scenario); });
  });
}
