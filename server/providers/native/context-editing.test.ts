/**
 * @covers CTX-EDIT-01
 */
import { describe, expect, test } from "bun:test";
import { buildRoundRequest } from "./agent-loop";
import { betaHeader } from "./long-window";
import { contextManagementFor, BETA_CONTEXT_MANAGEMENT, CONTEXT_EDIT_TRIGGER } from "./context-editing";
import { COMPACT_AT_UNMEASURED } from "./compaction";

const toolTurn = (i: number) => [
  { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { path: `f${i}` } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: `result ${i}` }] },
];

describe("API-side context editing", () => {
  test("the clearing fires before the local compaction", () => {
    expect(CONTEXT_EDIT_TRIGGER).toBeLessThan(COMPACT_AT_UNMEASURED);
  });

  test("the request carries clear_tool_uses and its beta", () => {
    const { body } = buildRoundRequest({ model: "claude-sonnet-4-5", history: [{ role: "user", content: "hi" }] } as never);
    expect(body.context_management).toEqual(contextManagementFor("claude-sonnet-4-5"));
    expect(betaHeader(false, true).split(",")).toContain(BETA_CONTEXT_MANAGEMENT);
    expect(betaHeader(false)).not.toContain(BETA_CONTEXT_MANAGEMENT);
  });

  test("the stored history and the sent prefix stay identical as the turn grows", () => {
    const history: any[] = [{ role: "user", content: "start" }, ...toolTurn(1), ...toolTurn(2)];
    const strip = (h: any[]) => JSON.stringify(h, (k, v) => (k === "cache_control" ? undefined : v));
    const first = buildRoundRequest({ model: "claude-sonnet-4-5", history } as never);
    const sentPrefix = strip(history);
    const edit1 = JSON.stringify(first.body.context_management);
    history.push(...toolTurn(3));
    const second = buildRoundRequest({ model: "claude-sonnet-4-5", history } as never);
    // Nothing local is rewritten: the earlier messages are byte for byte the ones sent before.
    expect(strip(history.slice(0, 5))).toBe(sentPrefix);
    expect(JSON.stringify(second.body.context_management)).toBe(edit1);
    expect(second.body.tools).toEqual(first.body.tools);
    expect(second.body.system).toEqual(first.body.system);
  });
});
