/**
 * The three answers to the weekly brake belong to the owner: an agent that
 * could call them would raise its own spending cap.
 *
 * @covers USAGE-33
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TASKS_DDL, TASKS_FK_STUBS_DDL } from "../db/test-schema";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import type { AppContext } from "../types";
import { parseHubBudgets, setHubBudgetSnapshotForTests } from "../usage/hub-project-budget";
import { createUsageRouter } from "./usage";
import { weeklyBudgetRows } from "./weekly-budgets";

const DIR = "/Users/a/Projects/zenocms";

function db(): Database {
  const d = new Database(":memory:");
  d.run(TASKS_DDL);
  d.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  d.run(TASKS_FK_STUBS_DDL);
  d.run("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  d.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261206211712-hub-budget-overrides.sql"), "utf8"));
  d.exec(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261209040303-budget-pass-expiry.sql"), "utf8"));
  d.run("INSERT INTO projects (id, name, path) VALUES ('p-zeno', 'zenocms', ?)", [DIR]);
  return d;
}

function setup(role: "owner" | "guest" = "owner") {
  const d = db();
  const ctx = {
    db: d,
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    requestIdentity: () => ({ role, deviceId: null }),
  } as unknown as AppContext;
  return { d, router: createUsageRouter(ctx) };
}

// `raise` last: `leave` clears a raise in force.
const ACTIONS = ["continue", "leave", "raise"] as const;

async function answer(router: ReturnType<typeof setup>["router"], action: string, opts: Parameters<typeof personRequest>[2]) {
  const path = `/api/usage/weekly-budgets/zenocms/${action}`;
  const req = await personRequest("POST", path, { ...opts, body: action === "raise" ? { pct: 80 } : {} });
  return (await router(req, new URL(req.url), path, "POST"))!;
}

const overrides = (d: Database) => (d.query("SELECT COUNT(*) AS n FROM hub_budget_overrides").get() as { n: number }).n;

const savedRequire = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
beforeEach(() => {
  delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  clearTestKey();
  setHubBudgetSnapshotForTests(parseHubBudgets({ projects: { zenocms: { match: ["zenocms"], budgetPct: 5 } } }, { projects: [{ name: "zenocms", claude: 6 }] }));
});
afterEach(() => {
  if (savedRequire === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = savedRequire;
  setRootAnchorForTests(undefined);
  clearTestKey();
  setHubBudgetSnapshotForTests(null);
});

describe("POST /api/usage/weekly-budgets/:project/…", () => {
  const callers: [string, "owner" | "guest", Record<string, string>][] = [
    ["a local script with no credential and no interface mark", "owner", {}],
    ["a local agent with its credential", "owner", { "x-agent-token": "t" }],
    ["a local agent that copies the interface mark", "owner", { ...INTERFACE_MARK, "x-agent-token": "t" }],
    ["a guest", "guest", { ...INTERFACE_MARK }],
  ];
  for (const [who, role, headers] of callers) {
    test(`${who} is refused on all three and nothing changes`, async () => {
      const { d, router } = setup(role);
      for (const action of ACTIONS) expect((await answer(router, action, { headers })).status).toBe(403);
      expect(overrides(d)).toBe(0);
      expect(weeklyBudgetRows(d)[0]).toMatchObject({ capPct: 5 });
    });
  }

  test("the owner answers from the app as before", async () => {
    const { d, router } = setup();
    for (const action of ACTIONS) expect((await answer(router, action, { headers: { ...INTERFACE_MARK } })).status).toBe(200);
    expect(weeklyBudgetRows(d)[0]).toMatchObject({ capPct: 80 });
  });

  test("behind the root anchor with no key registered, the click in the app still answers", async () => {
    setRootAnchorForTests(join(topicsHome(), "no-such-anchor.pub"));
    const { d, router } = setup();
    for (const action of ACTIONS) expect((await answer(router, action, { headers: { ...INTERFACE_MARK } })).status).toBe(200);
    expect(weeklyBudgetRows(d)[0]).toMatchObject({ capPct: 80 });
    expect((await answer(router, "raise", { headers: { ...INTERFACE_MARK, "x-agent-token": "t" } })).status).toBe(403);
  });

  test("where the person's signature is required, the signed answer passes and the bare mark does not", async () => {
    const key = await enrollTestKey();
    const { d, router } = setup();
    const unsigned = await answer(router, "raise", { headers: { ...INTERFACE_MARK } });
    expect(unsigned.status).toBe(403);
    expect((await unsigned.json() as { code?: string }).code).toBe("person_only");
    expect((await answer(router, "raise", { headers: { ...INTERFACE_MARK }, key: key.privateKey })).status).toBe(200);
    expect(weeklyBudgetRows(d)[0]).toMatchObject({ capPct: 80 });
  });
});
