/**
 * THE PER-FRAME SCANS DO NOT COPY THE TOPIC MAP AT EVERY CALL.
 *
 * Every stream frame re-runs the project work roll-up and the agents' grouping
 * over the same topic map. Each `Object.values(topics)` there was a fresh array
 * of every topic (16,000 on the real workspace): ~600 MB of garbage in 9.5
 * minutes of real frames, the half of what the renderer allocated.
 *
 * The map is wrapped in a Proxy that counts the times its keys are listed. The
 * per-map indexes list it once each; what must not happen is a listing per call.
 *
 * @covers ATTN-COST-01
 */
import { describe, expect, test } from "bun:test";
import { projectWorkFrom } from "../state/signals";
import { groupAgentSessions } from "./agentSessions";
import { chatSiblings } from "./titleTrail";
import type { Topic } from "../types";

const N = 2_000;
const CALLS = 10;

function countedMap(): { topics: Record<string, Topic>; listings: () => number } {
  const raw: Record<string, Topic> = {};
  for (let i = 0; i < N; i++) {
    const id = `t${i}`;
    raw[id] = {
      id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "", icon: "",
      createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z",
      archived: i % 10 !== 0, projectPath: i % 3 === 0 ? "/work/app" : "/work/site",
    } as Topic;
  }
  let listings = 0;
  const topics = new Proxy(raw, { ownKeys(target) { listings++; return Reflect.ownKeys(target); } });
  return { topics, listings: () => listings };
}

const signals = () => ({ turns: new Set(["t3"]), term: new Set<string>(), phaseActive: new Set<string>() });

describe("per-frame topic scans", () => {
  test("the project work roll-up lists the map once, not once per frame", () => {
    const { topics, listings } = countedMap();
    projectWorkFrom("/work/app", topics, [], signals(), new Map());
    const first = listings();
    for (let i = 1; i < CALLS; i++) projectWorkFrom("/work/app", topics, [], signals(), new Map());
    expect(listings()).toBe(first);
  });

  test("the project work roll-up reads the chats with a turn open, not every topic", () => {
    let reads = 0;
    const raw = countedMap().topics;
    const topics = new Proxy(raw, { get(target, key) { reads++; return Reflect.get(target, key); } });
    projectWorkFrom("/work/app", topics, [], signals(), new Map());
    const first = reads;
    for (let i = 1; i < CALLS; i++) expect(projectWorkFrom("/work/app", topics, [], signals(), new Map()).active).toEqual(["t3"]);
    expect(reads - first).toBeLessThan(CALLS * 5);
  });

  test("the agents' grouping lists the map once, not once per frame", () => {
    const { topics, listings } = countedMap();
    groupAgentSessions(topics, new Set(["t3"]), new Set());
    const first = listings();
    for (let i = 1; i < CALLS; i++) groupAgentSessions(topics, new Set(["t3"]), new Set());
    expect(listings()).toBe(first);
  });

  test("the chats beside a title list the map once, not once per title", () => {
    const { topics, listings } = countedMap();
    for (let i = 0; i < CALLS; i++) expect(chatSiblings(topics, "t30").length).toBeGreaterThan(1);
    expect(listings()).toBe(1);
  });

  test("the results are the ones of a fresh map with the same topics", () => {
    const a = countedMap().topics;
    const b = countedMap().topics;
    projectWorkFrom("/work/app", a, [], signals(), new Map());
    expect(projectWorkFrom("/work/app", a, [], signals(), new Map())).toEqual(projectWorkFrom("/work/app", b, [], signals(), new Map()));
    expect(groupAgentSessions(a, new Set(["t3"]), new Set())).toEqual(groupAgentSessions(b, new Set(["t3"]), new Set()));
  });
});
