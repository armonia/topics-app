/**
 * The native request body under the two prompt-cache modes.
 *
 * `complete()` (judges, plans, titles) runs through the same loop as a session
 * turn, so the mode has to reach `applyPromptCache` from `buildRoundRequest`:
 * a session turn keeps its 1h mark on the last message, a one-shot call writes
 * no message to the cache.
 *
 * @covers CHAT-CACHE-01
 */
import { describe, expect, test } from "bun:test";
import { buildRoundRequest, type AgentMessage } from "./agent-loop";

type Block = Record<string, unknown>;

function marksOf(body: Record<string, unknown>): { system: unknown[]; messages: unknown[] } {
  const system = (body.system as Block[]).map((b) => b.cache_control).filter(Boolean);
  const messages = (body.messages as AgentMessage[]).flatMap((m) =>
    // The loop's own Block type is a closed union with no index signature: go through unknown to read cache_control.
    Array.isArray(m.content) ? (m.content as unknown as Block[]).map((b) => b.cache_control).filter(Boolean) : [],
  );
  return { system, messages };
}

const history = (): AgentMessage[] => [{ role: "user", content: "Is the goal met?" }];

describe("buildRoundRequest cache mode", () => {
  test("a session turn (default) marks system and last message with 1h", () => {
    const { body } = buildRoundRequest({ model: "claude-haiku-4-5", history: history(), tools: () => [] });
    const m = marksOf(body);
    expect(m.system).toEqual([{ type: "ephemeral", ttl: "1h" }]);
    expect(m.messages).toEqual([{ type: "ephemeral", ttl: "1h" }]);
  });

  test("a one-shot call marks only the system, with 5m, and no message", () => {
    const { body } = buildRoundRequest({ model: "claude-haiku-4-5", history: history(), tools: () => [], cacheMode: "oneShot" });
    const m = marksOf(body);
    expect(m.system).toEqual([{ type: "ephemeral", ttl: "5m" }]);
    expect(m.messages).toEqual([]);
    expect((body.messages as AgentMessage[])[0]!.content).toBe("Is the goal met?");
  });
});
