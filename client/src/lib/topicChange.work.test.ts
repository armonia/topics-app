/**
 * WHAT ONE TOPIC CHANGE COSTS.
 *
 * Every topic change is a new map of every topic, mostly archive. On the real
 * window (2.5.161, 16,473 topics) the garbage of those rebuilds was collected
 * minutes later: 1.2 GB of footprint, two thirds of it dead. Two shapes stood
 * out in the heap: 135 KB arrays, one whole copy of the map per open question,
 * and 3.4 MB indexes by session key, built three times per change.
 *
 * @covers ATTN-COST-01
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { OpenQuestion } from "../../../shared/open-questions";
import { isAgentPath } from "../../../shared/agent-home";
import type { TerminalSessionInfo, Topic } from "../types";
import { agentTopicIds, groupAgentSessions } from "./agentSessions";
import { questionsOfLiveChats } from "./bellGroups";
import { buildSidebarItems } from "./buildSidebarItems";

const N = 2_000;
const JARVIS = "/Users/x/.topics/agents/jarvis";

/** Chats of projects and of agents, some of them children of another: the parent is any earlier topic. */
function map(pick: (i: number, of: number) => number = (i, of) => (i * 7) % of): Record<string, Topic> {
  const out: Record<string, Topic> = {};
  const paths = ["/work/app", "/work/site", JARVIS, undefined];
  for (let i = 0; i < N; i++) {
    const id = `t${i}`;
    out[id] = {
      id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
      createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z",
      archived: pick(i, 20) !== 0, projectPath: paths[pick(i, paths.length)],
      ...(i > 0 && pick(i, 3) === 0 ? { subagentOf: `topic:t${pick(i, i)}` } : {}),
    } as Topic;
  }
  return out;
}

const question = (i: number, topicId: string): OpenQuestion => ({ id: `q${i}`, topicId, question: "?", options: [], createdAt: "" });

const listed = Object.values;
const setOf = Map.prototype.set;
afterEach(() => { Object.values = listed; Map.prototype.set = setOf; });

describe("one topic change", () => {
  test("the open questions copy no list of the topics, however many they are", () => {
    const topics = map();
    const questions = Array.from({ length: 50 }, (_, i) => question(i, `t${i * 20}`));
    let copies = 0;
    Object.values = ((o: object) => { if (o === topics) copies++; return listed(o); }) as typeof Object.values;
    const rows = questionsOfLiveChats(questions, topics);
    Object.values = listed;
    expect(rows.length).toBeGreaterThan(0);
    expect(copies).toBe(0);
  });

  test("a question of an archived or missing chat is left out", () => {
    const topics = map();
    const asked = ["t0", "t1", "gone"].map((id, i) => question(i, id));
    expect(topics.t0.archived).toBe(false);
    expect(topics.t1.archived).toBe(true);
    expect(questionsOfLiveChats(asked, topics)).toEqual([{ question: asked[0], chatName: "t0", sessionKey: "topic:t0" }]);
  });

  test("sidebar and agents share one index by session key", () => {
    const topics = map();
    const terminals = [{ id: "term1", name: "term1", type: "claude-code", cwd: "/work/app", parentSessionKey: "topic:t0", createdAt: "2026-11-01T10:00:00.000Z" }] as TerminalSessionInfo[];
    let indexed = 0;
    Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      if (typeof k === "string" && k.startsWith("topic:")) indexed++;
      return setOf.call(this, k, v);
    } as typeof setOf;
    buildSidebarItems({ topics, terminalSessions: terminals, showArchived: false });
    groupAgentSessions(topics, new Set(), new Set(), new Set(), terminals);
    Map.prototype.set = setOf;
    // The index itself, plus the few chats that nest: not one entry per topic again.
    expect(indexed).toBeGreaterThanOrEqual(N);
    expect(indexed).toBeLessThan(N * 1.5);
  });

  test("a path that is nobody's is told without copying it", () => {
    const replaced = String.prototype.replace;
    let copies = 0;
    String.prototype.replace = function (this: string, ...a: Parameters<typeof replaced>) { copies++; return replaced.apply(this, a); } as typeof replaced;
    try { for (let i = 0; i < 100; i++) isAgentPath(`/work/app-${i}`); } finally { String.prototype.replace = replaced; }
    expect(copies).toBe(0);
    for (const own of [JARVIS, `${JARVIS}/`, String.raw`C:\Users\x\.topics\agents\jarvis\w`]) expect(isAgentPath(own)).toBe(true);
    for (const not of ["/Users/x/.topics/agents", "/work/agents/jarvis", "", null]) expect(isAgentPath(not)).toBe(false);
  });

  test("the agents' chats are the ones the parent lookup gives, on 60 random maps", () => {
    let seed = 42;
    const pick = (_: number, of: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % of; };
    for (let round = 0; round < 60; round++) {
      const topics = map(pick);
      const byKey = new Map(listed(topics).map((t) => [t.sessionKey, t]));
      const expected = listed(topics)
        .filter((t) => isAgentPath(t.projectPath) || isAgentPath(t.subagentOf ? byKey.get(t.subagentOf)?.projectPath : undefined))
        .map((t) => t.id);
      expect([...agentTopicIds(topics)]).toEqual(expected);
    }
  });
});
