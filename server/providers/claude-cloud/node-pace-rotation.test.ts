/**
 * @covers KANBAN-CLOUD-PACE-01
 * The pace brake is per account, and the launch reads the same pace as the brake: with the first
 * account of the rotation over its pace, the session opens on the next one under it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cloudPace, cloudPaceAccounts, setCloudPaceAccountOrder } from "../../usage/cloud-pace";
import type { QuotaHistorySample } from "../../usage/person-usage";
import { setCloudApiBase } from "./api";
import { createCloudAccountRotation } from "./accounts";
import { createCloudNodeClient } from "./node";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => { setCloudApiBase(null); setCloudPaceAccountOrder(() => []); });

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const body = () => ({ originTaskId: "999bf9c6aaaaaaaa", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/armonia/topics-app", baseBranch: "main" });

/** Three hours of weekly readings, keyed by the account's label as the sampler writes them. */
function samples(burn: Record<string, [number, number]>): QuotaHistorySample[] {
  return [3, 2, 1, 0].map((h) => ({
    t: Math.floor((NOW - h * HOUR) / 1000),
    s: Object.fromEntries(Object.entries(burn).map(([a, [from, to]]) => [`claude|${a}|7d`, from + ((to - from) * (3 - h)) / 3])),
    r: Object.fromEntries(Object.keys(burn).map((a) => [`claude|${a}|7d`, Math.floor((NOW + 24 * HOUR) / 1000)])),
  }));
}

function setup(burn: Record<string, [number, number]>, priority: number) {
  const labels: Record<string, string> = { "auto-1": "first", "auto-4": "second" };
  const nameOf = (name: string) => labels[name] ?? name;
  const launches: string[] = [];
  const api = {
    defaultEnvironmentId: async (account?: string) => ({ id: `env-${account}`, account: account ?? null }),
    createSession: async (_s: unknown, account?: string) => { launches.push(account ?? "?"); return `session-${account}`; },
  };
  const rotation = createCloudAccountRotation({
    accounts: () => [{ name: "auto-1", label: "first", priority: 10 }, { name: "auto-4", label: "second", priority: 5 }],
    quotaOf: () => ({ fiveHour: 10, sevenDay: 10 }),
  });
  setCloudPaceAccountOrder(() => rotation.order(), nameOf);
  const pace = cloudPace(samples(burn), NOW, rotation.order().map(nameOf));
  const node = createCloudNodeClient({
    api: api as never, repoPathOfTask: () => null, rotation,
    paceAccounts: (_taskId: string, accounts: string[]) => cloudPaceAccounts(accounts, priority, false, pace),
  });
  return { node, launches };
}

describe("cloud launch within the pace", () => {
  test("first account over, second under: the session opens on the second", async () => {
    const t = setup({ first: [40, 60], second: [0, 0] }, 2);
    await t.node.createRun({ body: body() });
    expect(t.launches).toEqual(["auto-4"]);
  });

  test("every account over: a normal card opens nothing and waits", async () => {
    const t = setup({ first: [40, 60], second: [40, 60] }, 2);
    const err = await t.node.createRun({ body: body() }).catch((e) => e);
    expect(err.reason).toBe("cloud_quota");
    expect(t.launches).toEqual([]);
  });

  test("every account over: an urgent card passes, in the rotation's order", async () => {
    const t = setup({ first: [40, 60], second: [40, 60] }, 4);
    await t.node.createRun({ body: body() });
    expect(t.launches).toEqual(["auto-1"]);
  });

  test("pace unreadable: the rotation's order, as before", () => {
    expect(cloudPaceAccounts(["auto-1", "auto-4"], 2, false, null)).toEqual(["auto-1", "auto-4"]);
  });
});
