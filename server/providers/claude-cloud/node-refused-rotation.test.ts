/**
 * @covers KANBAN-76
 * A repository refused to ONE cloud account is not refused to the cloud: with a rotation the gate
 * discards the cloud only when every account that may launch has a live refusal, and the launch
 * goes to an account without one (17/12/2026: auto-1 refused topics-app, the cloud sat empty all
 * night while auto-4 could clone).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CloudRepoAccessError, setCloudApiBase } from "./api";
import { createCloudAccountRotation } from "../../../scripts/lib/auth/accounts";
import { createCloudNodeClient } from "./node";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => setCloudApiBase(null));

const ORIGIN = "https://github.com/armonia/topics-app";
const SLUG = "armonia/topics-app";
const HOUR = 3_600_000;
const body = () => ({ originTaskId: "999bf9c6aaaaaaaa", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: ORIGIN, baseBranch: "main" });

function setup() {
  let clock = 1_000_000;
  const refusing = new Set<string>(["auto-1"]);
  const launches: string[] = [];
  const api = {
    defaultEnvironmentId: async (account?: string) => ({ id: `env-${account}`, account: account ?? null }),
    createSession: async (_s: unknown, account?: string) => {
      launches.push(account ?? "?");
      if (refusing.has(account ?? "")) throw new CloudRepoAccessError(`GitHub repository access check failed for ${SLUG}`, account ?? null);
      return `session-${account}-${launches.length}`;
    },
  };
  const rotation = createCloudAccountRotation({
    accounts: () => [{ name: "auto-1", label: null, priority: 10 }, { name: "auto-4", label: null, priority: 5 }],
    quotaOf: () => ({ fiveHour: 10, sevenDay: 10 }),
    now: () => clock,
  });
  const node = createCloudNodeClient({ api: api as never, repoPathOfTask: () => null, rotation, now: () => clock });
  return { node, refusing, launches, tick: (ms: number) => { clock += ms; }, now: () => clock };
}

describe("cloud refusal per account, not per repository", () => {
  test("auto-1 refused, auto-4 not: the gate keeps the cloud and the launch goes to auto-4 without asking auto-1 again", async () => {
    const t = setup();
    // The first launch learns auto-1's refusal and lands on auto-4.
    const first = await t.node.createRun({ body: body() });
    expect(first.runId).toStartWith("session-auto-4");
    expect(t.launches).toEqual(["auto-1", "auto-4"]);
    expect(t.node.repoRefusal(SLUG)).toBeNull();
    expect(t.node.repoRefused(SLUG)).toBe(false);
    // The next launch skips the account that refused: it goes straight to auto-4.
    t.launches.length = 0;
    const second = await t.node.createRun({ body: { ...body(), originTaskId: "888bf9c6aaaaaaaa" } });
    expect(second.runId).toStartWith("session-auto-4");
    expect(t.launches).toEqual(["auto-4"]);
  });

  test("both refused: the gate discards the cloud, with each account and its expiry; nobody is asked until one expires", async () => {
    const t = setup();
    t.refusing.add("auto-4");
    const err = await t.node.createRun({ body: body() }).catch((e) => e);
    expect(err.reason).toBe("cloud_repo");
    const refusal = t.node.repoRefusal(SLUG);
    expect(refusal).toEqual({ repo: SLUG, accounts: [{ account: "auto-1", untilMs: t.now() + 6 * HOUR }, { account: "auto-4", untilMs: t.now() + 6 * HOUR }] });
    expect(t.node.repoRefused(SLUG)).toBe(true);
    // Another launch asks nobody: every account is known to refuse.
    t.launches.length = 0;
    const again = await t.node.createRun({ body: body() }).catch((e) => e);
    expect(again.reason).toBe("cloud_repo");
    expect(t.launches).toEqual([]);
    // Past the expiry the cloud is a choice again.
    t.tick(6 * HOUR + 1);
    expect(t.node.repoRefusal(SLUG)).toBeNull();
  });
});
