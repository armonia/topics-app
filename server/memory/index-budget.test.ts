// @covers CTX-MEM-03
import { describe, expect, test } from "bun:test";
import { collectHealth } from "../system/health";
import { indexNearLimit, indexUsagePercent } from "./index-budget";
import { storeProblems, type MemoryStore } from "./stores";

const store = (chars: number, lines = 10): MemoryStore => ({
  id: "project:p",
  kind: "project",
  ownerAgentId: null,
  path: "/p",
  index: { path: "/p/MEMORY.md", lines, chars, overLimit: chars > 25_000 || lines > 200 },
  cards: [{ file: "a.md", name: "a", description: "", type: "note" }],
  receivedBy: ["x"],
  readableBy: [],
});

describe("index budget", () => {
  test("an index of 20,471 characters is at 82% and is a problem naming that share", () => {
    const s = store(20_471);
    expect(indexUsagePercent(s)).toBe(82);
    const problems = storeProblems(s);
    expect(problems.map((p) => p.kind)).toEqual(["index-near-limit"]);
    expect(problems[0]!.percent).toBe(82);
    const health = collectHealth({ agents: [], stores: [s], jobs: [], chats: [], contradictions: [], tools: [], sharedRulesPresent: true, consistency: { projectIssues: [], notificationIssues: { ghostTopics: [], staleReviews: [] }, rework: null } });
    expect(health.map((h) => h.type)).toEqual(["memory-index-near-limit"]);
    expect(health[0]!.sentence).toContain("82%");
    expect(health[0]!.destination).toBeTruthy();
  });

  test("the line limit counts too: 130 lines of 200 is 65%", () => {
    expect(indexNearLimit(store(1000, 130))).toBe(true);
  });

  test("at 60% exactly and below there is no problem", () => {
    expect(indexNearLimit(store(15_000))).toBe(false);
    expect(indexNearLimit(store(15_001))).toBe(true);
    expect(storeProblems(store(5_000))).toEqual([]);
  });

  test("past the limit it stays the over-limit problem, not two", () => {
    expect(storeProblems(store(30_000)).map((p) => p.kind)).toEqual(["index-over-limit"]);
  });
});
