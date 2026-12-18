/**
 * @covers CI-DYNAMIC-01
 */
import { describe, expect, test } from "bun:test";
import { billedHours, cloudInit, createServer, decide, listServers, mergeQueue, SERVER_LABEL, type Config, type HServer } from "./ci-dynamic-server";

const now = Date.UTC(2026, 11, 18, 12, 0, 0);
const cfg = { thresholdMin: 45, budget: 10, hourlyPrice: 10 / 190 };
const q = (minAgo: number) => [{ enqueuedAt: new Date(now - minAgo * 60_000).toISOString() }];
const mkServer = (id = 1): HServer => ({ id, name: "x", created: "", status: "running", labels: { [SERVER_LABEL]: "1" } });
const empty = { servers: [] };

describe("decide", () => {
  test("wait under 45 min: nothing", () => expect(decide({ queue: q(44), servers: [], ledger: empty, now, cfg }).kind).toBe("none"));
  test("wait over 45 min: create", () => expect(decide({ queue: q(46), servers: [], ledger: empty, now, cfg }).kind).toBe("create"));
  test("empty queue deletes the server", () => expect(decide({ queue: [], servers: [mkServer(7)], ledger: empty, now, cfg })).toEqual({ kind: "delete", id: 7 }));
  test("no second server", () => expect(decide({ queue: q(120), servers: [mkServer()], ledger: empty, now, cfg }).kind).toBe("none"));
  test("budget reached: no create", () => {
    const ledger = { servers: [{ id: 1, start: Date.UTC(2026, 11, 1), end: Date.UTC(2026, 11, 1) + 190 * 3_600_000 }] };
    expect(decide({ queue: q(120), servers: [], ledger, now, cfg })).toEqual({ kind: "none", reason: "monthly budget reached" });
  });
  test("one hour under the cap still creates", () => {
    const ledger = { servers: [{ id: 1, start: Date.UTC(2026, 11, 1), end: Date.UTC(2026, 11, 1) + 189 * 3_600_000 }] };
    expect(decide({ queue: q(120), servers: [], ledger, now, cfg }).kind).toBe("create");
  });
});

describe("billedHours", () => {
  const ms = Date.UTC(2026, 11, 1);
  test("every started hour counts whole", () => expect(billedHours({ servers: [{ id: 1, start: ms, end: ms + 61 * 60_000 }] }, now, ms)).toBe(2));
  test("a few seconds is one hour", () => expect(billedHours({ servers: [{ id: 1, start: ms, end: ms + 5_000 }] }, now, ms)).toBe(1));
  test("open entry runs until now", () => expect(billedHours({ servers: [{ id: 1, start: now - 90 * 60_000, end: null }] }, now, ms)).toBe(2));
  test("previous month ignored", () => expect(billedHours({ servers: [{ id: 1, start: ms - 9e8, end: ms - 8e8 }] }, now, ms)).toBe(0));
});

describe("clients with real-shaped responses", () => {
  const c = { token: "t", location: "l", serverType: "s", image: "i", repo: "o/r", firewallId: 5 } as Config;
  test("list servers", async () => {
    const f = (async () => new Response(JSON.stringify({ servers: [{ id: 42, name: "a", created: "2026-12-18T10:00:00+00:00", status: "running", labels: { [SERVER_LABEL]: "1" } }], meta: { pagination: { page: 1 } } }))) as unknown as typeof fetch;
    expect((await listServers(c, f))[0].id).toBe(42);
  });
  test("create sends firewall and label", async () => {
    let body: any;
    const f = (async (_u: string, init: RequestInit) => { body = JSON.parse(init.body as string); return new Response(JSON.stringify({ server: { id: 9, name: "n", created: "", status: "initializing", labels: body.labels }, action: {} }), { status: 201 }); }) as unknown as typeof fetch;
    expect((await createServer(c, "ud", "n", f)).id).toBe(9);
    expect(body.firewalls).toEqual([{ firewall: 5 }]);
    expect(body.labels[SERVER_LABEL]).toBe("1");
  });
  test("merge queue GraphQL shape, and null queue", async () => {
    const ok = (async () => new Response(JSON.stringify({ data: { repository: { mergeQueue: { entries: { nodes: [{ enqueuedAt: "2026-12-18T10:00:00Z" }] } } } } }))) as unknown as typeof fetch;
    expect(await mergeQueue(c, "g", ok)).toHaveLength(1);
    const none = (async () => new Response(JSON.stringify({ data: { repository: { mergeQueue: null } } }))) as unknown as typeof fetch;
    expect(await mergeQueue(c, "g", none)).toEqual([]);
  });
  test("cloud-init keeps ssh only and cleans the token", () => {
    const ud = cloudInit({ repo: "o/r", runnersScriptUrl: "https://x/ci-runners.sh" }, "REG", "REM");
    expect(ud).toContain("--dport 22");
    expect(ud).toContain("rm -f /root/ci-env");
  });
});
