/**
 * The usage hub's project budgets seen from Topics: the weekly brake reads
 * them, a chat's new project is registered with low priority and 5%.
 *
 * @covers USAGE-33
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  configureHubProjectBudget, parseHubBudgets, refreshHubProjectBudget, seedChatProjectOnHub,
  setHubBudgetSnapshotForTests, SNAPSHOT_MAX_AGE_MS, weeklyBudgetOverrun, weeklyBudgetRefusal,
} from "./hub-project-budget";

afterEach(() => configureHubProjectBudget(null));

const settings = { projects: { "pawmart-remake": { match: ["pawmart-remake"], budgetPct: 5 }, Free: { match: ["free"] }, Big: { budgetPct: 40 } } };
const live = { projects: [{ name: "pawmart-remake", claude: 7.5 }, { name: "Big", claude: 3 }] };

describe("parseHubBudgets", () => {
  test("every project with its share of the week, the default cap when it has none; a missing match is the name", () => {
    expect(parseHubBudgets(settings, live)).toEqual([
      { name: "pawmart-remake", match: ["pawmart-remake"], budgetPct: 5, claudePct: 7.5, budgetSource: "set" },
      { name: "Free", match: ["free"], budgetPct: 10, claudePct: 0, budgetSource: "default" },
      { name: "Big", match: ["Big"], budgetPct: 40, claudePct: 3, budgetSource: "set" },
    ]);
    expect(parseHubBudgets(null, null)).toEqual([]);
  });
});

describe("weeklyBudgetOverrun", () => {
  test("a folder of a project past its budget, worktrees and subfolders included", () => {
    setHubBudgetSnapshotForTests(parseHubBudgets(settings, live));
    expect(weeklyBudgetOverrun("/Users/a/Projects/pawmart-remake")?.name).toBe("pawmart-remake");
    expect(weeklyBudgetOverrun("/Users/a/Projects/pawmart-remake/web")?.name).toBe("pawmart-remake");
    expect(weeklyBudgetOverrun("/Users/a/Projects/Big")).toBeNull(); // 3% of 40%
    expect(weeklyBudgetOverrun("/Users/a/Projects/other")).toBeNull();
    expect(weeklyBudgetRefusal(weeklyBudgetOverrun("/Users/a/Projects/pawmart-remake")!))
      .toStartWith("In pausa: il progetto pawmart-remake ha superato il suo budget settimanale");
  });

  test("fail open: no snapshot, no folder, or a snapshot too old to be a fact", () => {
    expect(weeklyBudgetOverrun("/Users/a/Projects/pawmart-remake")).toBeNull();
    setHubBudgetSnapshotForTests(parseHubBudgets(settings, live), Date.now() - SNAPSHOT_MAX_AGE_MS - 1);
    expect(weeklyBudgetOverrun("/Users/a/Projects/pawmart-remake")).toBeNull();
    setHubBudgetSnapshotForTests(parseHubBudgets(settings, live));
    expect(weeklyBudgetOverrun(null)).toBeNull();
  });

  test("refresh reads settings and live from the hub, at most once a minute", async () => {
    const asked: string[] = [];
    configureHubProjectBudget({
      base: () => "http://hub.test",
      fetchImpl: (async (url: unknown) => {
        asked.push(String(url));
        return new Response(JSON.stringify(String(url).endsWith("/live") ? live : settings), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await refreshHubProjectBudget();
    await refreshHubProjectBudget();
    expect(asked.sort()).toEqual(["http://hub.test/api/live", "http://hub.test/api/project-settings"]);
    expect(weeklyBudgetOverrun("/x/pawmart-remake")?.claudePct).toBe(7.5);
  });

  test("a hub that does not answer blocks nobody", async () => {
    configureHubProjectBudget({ base: () => "http://hub.test", fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
    await refreshHubProjectBudget();
    expect(weeklyBudgetOverrun("/x/pawmart-remake")).toBeNull();
  });
});

describe("seedChatProjectOnHub", () => {
  function hub(existing: Record<string, unknown>) {
    const posts: unknown[] = [];
    configureHubProjectBudget({
      base: () => "http://hub.test",
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        if (init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return new Response("{}", { status: 200 }); }
        return new Response(JSON.stringify({ projects: existing }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    return posts;
  }

  test("a new project: low priority, 5% of the week", async () => {
    const posts = hub({});
    expect(await seedChatProjectOnHub("fresh")).toBe("seeded");
    expect(posts).toEqual([{ name: "fresh", priority: "bassa", budgetPct: 5 }]);
  });

  test("a project the hub already knows is never touched", async () => {
    const posts = hub({ fresh: { match: ["fresh"], priority: "alta" } });
    expect(await seedChatProjectOnHub("fresh")).toBe("exists");
    expect(posts).toEqual([]);
  });

  test("not wired: nothing is sent", async () => {
    expect(await seedChatProjectOnHub("fresh")).toBe("off");
  });
});
