/**
 * @covers CI-DYNAMIC-01
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alert,
  billedHours,
  cloudInit,
  configFromEnv,
  decide,
  drainRunners,
  removeRunners,
  resolveTypes,
  timerUnit,
  type Config,
  type HServer,
  type Ledger,
  SERVER_LABEL,
  spendOf,
  tick,
} from "./ci-dynamic-server";

const H = 3_600_000;
const M = 60_000;
const T = (s: string) => Date.parse(s);
const cfg: Config = {
  token: "t",
  location: "loc",
  typeNames: ["big", "alt"],
  bootMin: 30,
  types: [
    { name: "big", hourly: 0.177 },
    { name: "alt", hourly: 0.177 },
  ],
  image: "ubuntu-24.04",
  budget: 31.51,
  thresholdMin: 45,
  queueDepth: 4,
  tickMin: 5,
  drainMin: 35,
  repo: "o/r",
  runnerPrefix: "ci-dynamic",
  rawBase: "https://raw.example/o/r/main",
};
const empty: Ledger = { month: "", spent: 0, day: "", daySpent: 0, closed: 0 };
const mkServer = (id: number, created: number, price = 177): HServer => ({
  id,
  name: `s${id}`,
  status: "running",
  created: new Date(created).toISOString(),
  labels: { [SERVER_LABEL]: "1", "ci-dyn-price": String(price) },
});
const queueWaiting = (now: number, min: number) => [{ enqueuedAt: new Date(now - min * M).toISOString() }];
const NOW = T("2026-12-10T12:00:00Z");

describe("when to create and to delete", () => {
  test("wait under the threshold does not create, over it does", () => {
    expect(decide({ queue: queueWaiting(NOW, 44), servers: [], ledger: empty, now: NOW, cfg }).kind).toBe("none");
    expect(decide({ queue: queueWaiting(NOW, 45), servers: [], ledger: empty, now: NOW, cfg }).kind).toBe("none");
    expect(decide({ queue: queueWaiting(NOW, 46), servers: [], ledger: empty, now: NOW, cfg }).kind).toBe("create");
  });
  test("an empty queue early in the paid hour keeps the server", () => {
    const s = mkServer(7, NOW - H - 10 * M);
    expect(decide({ queue: [], servers: [s], ledger: empty, now: NOW, cfg })).toEqual({ kind: "none", reason: "queue empty, hour already paid" });
  });
  test("an empty queue deletes the server when the paid hour is about to end, and does nothing without one", () => {
    const s = mkServer(7, NOW - H - 55 * M);
    expect(decide({ queue: [], servers: [s], ledger: empty, now: NOW, cfg })).toEqual({ kind: "delete", id: 7, reason: "queue empty" });
    expect(decide({ queue: [], servers: [], ledger: empty, now: NOW, cfg }).kind).toBe("none");
  });
  const justQueued = (n: number) => Array.from({ length: n }, () => ({ enqueuedAt: new Date(NOW).toISOString() }));
  test("a queue of 4 entries creates the server without waiting for the threshold", () => {
    expect(decide({ queue: justQueued(4), servers: [], ledger: empty, now: NOW, cfg }).kind).toBe("create");
  });
  test("3 entries just queued do not create the server", () => {
    expect(decide({ queue: justQueued(3), servers: [], ledger: empty, now: NOW, cfg })).toEqual({ kind: "none", reason: "wait under threshold" });
  });
  test("a deep queue does not get past a spent budget", () => {
    const spent: Ledger = { month: "2026-12", spent: 31510, day: "", daySpent: 0, closed: 0 };
    expect(decide({ queue: justQueued(4), servers: [], ledger: spent, now: NOW, cfg })).toEqual({ kind: "none", reason: "monthly budget reached" });
  });
  test("never a second server", () => {
    const s = mkServer(7, NOW - 10 * M);
    expect(decide({ queue: queueWaiting(NOW, 120), servers: [s], ledger: empty, now: NOW, cfg })).toEqual({ kind: "none", reason: "server already exists" });
  });
  test("servers without our label are not ours", () => {
    const other: HServer = { ...mkServer(9, NOW - H), labels: {} };
    expect(decide({ queue: queueWaiting(NOW, 120), servers: [other], ledger: empty, now: NOW, cfg }).kind).toBe("create");
  });
});

describe("hours and money", () => {
  test("every started hour counts whole", () => {
    expect(billedHours(NOW, NOW)).toBe(1);
    expect(billedHours(NOW - M, NOW)).toBe(1);
    expect(billedHours(NOW - H, NOW)).toBe(1);
    expect(billedHours(NOW - H - M, NOW)).toBe(2);
  });
  test("a server the ledger never saw is counted from its created field", () => {
    const s = mkServer(1, NOW - 3 * H - M);
    expect(spendOf(empty, [s], NOW, cfg).monthSpent).toBe(4 * 177);
  });
  test("a server is counted at the price it was born with", () => {
    const s = mkServer(1, NOW - H / 2, 500);
    expect(spendOf(empty, [s], NOW, cfg).monthSpent).toBe(500);
  });
  test("a server already folded into the ledger is not counted twice", () => {
    const s = mkServer(1, NOW - H / 2);
    const l: Ledger = { month: "2026-12", spent: 177, day: "2026-12-10", daySpent: 177, closed: 1 };
    expect(spendOf(l, [s], NOW, cfg).monthSpent).toBe(177);
  });
  test("a ledger of a past month or day counts for nothing", () => {
    const l: Ledger = { month: "2026-11", spent: 31000, day: "2026-12-09", daySpent: 900, closed: 0 };
    const sp = spendOf(l, [], NOW, cfg);
    expect(sp.monthSpent).toBe(0);
    expect(sp.daySpent).toBe(0);
  });
});

describe("daily quota", () => {
  const c = { ...cfg, budget: 30 };
  test("quota is what is left over the days left", () => {
    // 10 December: 22 days left of 31 (today included), nothing spent
    expect(Math.round(spendOf(empty, [], T("2026-12-10T08:00:00Z"), c).quota)).toBe(Math.round(30000 / 22));
  });
  test("the unspent carries over, but a day never exceeds twice the average", () => {
    const sp = spendOf(empty, [], T("2026-12-30T08:00:00Z"), c);
    expect(sp.quota).toBeCloseTo((2 * 30000) / 31, 5);
  });
  test("a day that spent more shrinks the next ones", () => {
    const l: Ledger = { month: "2026-12", spent: 15000, day: "2026-12-09", daySpent: 15000, closed: 0 };
    expect(spendOf(l, [], T("2026-12-10T08:00:00Z"), c).quota).toBeCloseTo(15000 / 22, 5);
  });
  test("no creation once today's quota cannot hold one more hour", () => {
    const l: Ledger = { month: "2026-12", spent: 1300, day: "2026-12-10", daySpent: 1300, closed: 0 };
    const a = decide({ queue: queueWaiting(NOW, 90), servers: [], ledger: l, now: NOW, cfg });
    expect(a).toEqual({ kind: "none", reason: "daily quota reached" });
  });
});

describe("rigid monthly cap", () => {
  test("no creation when one more hour does not fit the month", () => {
    const l: Ledger = { month: "2026-12", spent: 31400, day: "2026-11-30", daySpent: 0, closed: 0 };
    const a = decide({ queue: queueWaiting(NOW, 90), servers: [], ledger: l, now: T("2026-12-31T08:00:00Z"), cfg });
    expect(a).toEqual({ kind: "none", reason: "monthly budget reached" });
  });
  test("one hour that fits exactly is allowed, one cent more is not", () => {
    const day = T("2026-12-31T08:00:00Z");
    const fits: Ledger = { month: "2026-12", spent: 31510 - 177, day: "", daySpent: 0, closed: 0 };
    expect(decide({ queue: queueWaiting(day, 90), servers: [], ledger: fits, now: day, cfg }).kind).toBe("create");
    const over: Ledger = { ...fits, spent: 31510 - 176 };
    expect(decide({ queue: queueWaiting(day, 90), servers: [], ledger: over, now: day, cfg }).kind).toBe("none");
  });
  test("a running server is deleted just before the hour that would not fit, even with a queue", () => {
    const day = T("2026-12-31T08:00:00Z");
    const s = mkServer(3, day - 55 * M); // 5 minutes to the next started hour
    const spent: Ledger = { month: "2026-12", spent: 31510 - 177 - 100, day: "2026-12-31", daySpent: 0, closed: 0 };
    expect(decide({ queue: queueWaiting(day, 90), servers: [s], ledger: spent, now: day, cfg })).toMatchObject({ kind: "delete", id: 3 });
  });
  test("it stays while the next hour fits, and while the hour is far from its end", () => {
    const day = T("2026-12-31T08:00:00Z");
    const rich = { ...empty };
    expect(decide({ queue: queueWaiting(day, 90), servers: [mkServer(3, day - 55 * M)], ledger: rich, now: day, cfg }).kind).toBe("none");
    const poor: Ledger = { month: "2026-12", spent: 31510, day: "", daySpent: 0, closed: 0 };
    expect(decide({ queue: queueWaiting(day, 90), servers: [mkServer(3, day - 20 * M)], ledger: poor, now: day, cfg }).kind).toBe("none");
  });
});

describe("drain before the last paid hour ends", () => {
  // Today's quota is spent: the hour after the running one does not fit.
  const tight: Ledger = { month: "2026-12", spent: 1300, day: "2026-12-10", daySpent: 1300, closed: 0 };
  const at = (leftMin: number, ledger = tight, queue = queueWaiting(NOW, 90)) =>
    decide({ queue, servers: [mkServer(3, NOW - (60 - leftMin) * M)], ledger, now: NOW, cfg });

  test("40 minutes left: it still takes jobs", () => {
    expect(at(40).kind).toBe("none");
  });
  test("30 minutes left: drain, and every later round says it again", () => {
    expect(at(30)).toEqual({ kind: "drain", id: 3, reason: "daily quota spent, drain: 30 min left in the paid hour" });
    expect(at(25).kind).toBe("drain");
    expect(at(15).kind).toBe("drain");
  });
  test("5 minutes left: deleted at the same time as before", () => {
    expect(at(5)).toEqual({ kind: "delete", id: 3, reason: "daily quota spent" });
  });
  test("a quota that fits the next hour never drains", () => {
    expect(at(30, empty).kind).toBe("none");
  });
  test("an empty queue drains only when the next hour does not fit either", () => {
    expect(at(30, tight, []).kind).toBe("drain");
    expect(at(30, empty, [])).toEqual({ kind: "none", reason: "queue empty, hour already paid" });
  });
  test("a paid hour that ends after midnight UTC is judged on the new day's quota, as the delete will be", () => {
    const now = T("2026-12-10T23:40:00Z");
    const a = decide({ queue: queueWaiting(now, 90), servers: [mkServer(3, T("2026-12-10T23:10:00Z"))], ledger: tight, now, cfg });
    expect(a.kind).toBe("none");
  });
});

/** Runs `fn` and returns what it wrote on stdout. */
async function logged(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return lines.join("\n");
}

describe("draining the runners", () => {
  const box = { id: 55, labels: { "topics-ci-ledger": "1", month: "2026-12", spent: "1300", day: "2026-12-10", day_spent: "1300" } };
  const runners = [
    { id: 1, name: "ci-dynamic-1", status: "online", busy: true, labels: [{ name: "permanent" }] },
    { id: 2, name: "ci-dynamic-light-1", status: "offline", labels: [{ name: "permanent-light" }] },
    { id: 3, name: "ci-dynamic-merge-1", status: "online", labels: [] },
    { id: 4, name: "topics-permanent-node-1", status: "online", labels: [{ name: "permanent" }] },
  ];
  const writes = (calls: Call[]) => calls.filter((x) => x.method === "DELETE").map((x) => x.url.replace("https://api.github.com/repos/o/r", ""));

  test("every custom label goes, only from our runners that still carry one", async () => {
    const api = fakeApi({ runners });
    expect(await drainRunners(cfg, "gh", api.f)).toBe(2);
    expect(writes(api.calls)).toEqual(["/actions/runners/1/labels", "/actions/runners/2/labels"]);
  });
  test("a second round on bare runners writes nothing", async () => {
    const api = fakeApi({ runners: runners.map((r) => ({ ...r, labels: [] })) });
    expect(await drainRunners(cfg, "gh", api.f)).toBe(0);
    expect(writes(api.calls)).toEqual([]);
  });
  test("a refused label removal is an error, after the other runners were tried", async () => {
    const api = fakeApi({ runners });
    const f = (async (u: string | URL | Request, i?: RequestInit) => {
      const r = await api.f(u, i);
      return String(u).endsWith("/runners/1/labels") ? new Response("{}", { status: 500 }) : r;
    }) as unknown as typeof fetch;
    await expect(drainRunners(cfg, "gh", f)).rejects.toThrow("500");
    expect(writes(api.calls)).toContain("/actions/runners/2/labels");
  });
  test("tick drains the runners, keeps the server and says why", async () => {
    const api = fakeApi({ servers: [mkServer(8, NOW - 30 * M)], box, queue: longWait(NOW), runners });
    const out = await logged(async () => expect((await tick(cfg, "gh", NOW, false, api.f)).kind).toBe("drain"));
    expect(writes(api.calls)).toEqual(["/actions/runners/1/labels", "/actions/runners/2/labels"]);
    expect(out).toContain("30 min left");
    expect(out).toContain("1 job(s) still running");
  });
  test("a dry run drains nothing", async () => {
    const api = fakeApi({ servers: [mkServer(8, NOW - 30 * M)], box, queue: longWait(NOW), runners });
    expect((await tick(cfg, "gh", NOW, true, api.f)).kind).toBe("drain");
    expect(writes(api.calls)).toEqual([]);
  });
  test("the delete log names the jobs it cuts", async () => {
    const api = fakeApi({ servers: [mkServer(8, NOW - 55 * M)], box, queue: longWait(NOW), runners });
    const out = await logged(() => tick(cfg, "gh", NOW, false, api.f));
    expect(out).toContain("daily quota spent; 5 min left in the paid hour; 1 job(s) still running (ci-dynamic-1)");
  });
  test("the creation log says when it will stop taking jobs", async () => {
    // 31.51 over 22 days left is 1.432 a day: 8 hours of 0.177 from 12:00, so 20:00, and the drain 35 minutes before.
    const out = await logged(() => tick(cfg, "gh", NOW, false, fakeApi({ queue: longWait(NOW) }).f));
    expect(out).toContain("8 paid hour(s)");
    expect(out).toContain("stops taking new jobs at 19:25 UTC");
  });
});

describe("a server that crosses the month start", () => {
  const newMonth = T("2027-02-01T00:20:00Z");
  const created = T("2027-01-31T23:10:00Z"); // 70 minutes: two started hours, one of them in January
  test("only the started hours of the new month are charged to it", () => {
    expect(spendOf(empty, [mkServer(1, created)], newMonth, cfg).monthSpent).toBe(177);
  });
  test("decide reads the same split: it stays with a quota that fits one hour of February", () => {
    const c = { ...cfg, budget: 10.08, tickMin: 30 };
    expect(decide({ queue: queueWaiting(newMonth, 90), servers: [mkServer(1, created)], ledger: empty, now: newMonth, cfg: c }).kind).toBe("none");
  });
});

describe("fallback type", () => {
  test("only the types that fit the quota are offered, in the configured order", () => {
    const c: Config = { ...cfg, types: [{ name: "cx53", hourly: 2 }, { name: "cpx62", hourly: 0.177 }] };
    const a = decide({ queue: queueWaiting(NOW, 90), servers: [], ledger: empty, now: NOW, cfg: c });
    expect(a).toMatchObject({ kind: "create", types: [{ name: "cpx62" }] });
  });
});

// Answers shaped as Hetzner Cloud and GitHub send them (GET /pricing: gross and net per location, as strings).
const price = (gross: string, location = "loc") => ({ location, price_hourly: { net: String(Number(gross) / 1.22), gross }, price_monthly: { net: "1", gross: "1" } });
const PRICE_LIST = {
  pricing: {
    currency: "EUR",
    vat_rate: "22.00",
    primary_ips: [{ type: "ipv4", prices: [price("0.0010"), price("0.0050", "other")] }, { type: "ipv6", prices: [price("0.0")] }],
    server_types: [
      { id: 1, name: "big", prices: [price("0.1760"), price("0.9", "other")] },
      { id: 2, name: "alt", prices: [price("0.1760")] },
      { id: 3, name: "cx53", prices: [price("0.1760")] },
      { id: 4, name: "cpx62", prices: [price("0.1790")] },
    ],
  },
};
type Call = { method: string; url: string; body?: unknown };
function fakeApi(opts: { servers?: HServer[]; box?: { id: number; labels: Record<string, string> } | null; queue?: string[]; createFailsFor?: string[]; createLimit?: boolean; deleteFails?: boolean; pricingFails?: boolean; runners?: { id: number; name: string; status?: string; busy?: boolean; labels?: { name: string }[] }[] } = {}) {
  const calls: Call[] = [];
  const created: unknown[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    if (url.endsWith("/pricing")) return opts.pricingFails ? json({ error: { code: "service_error", message: "down" } }, 503) : json(PRICE_LIST);
    if (url.includes("/servers?label_selector")) return json({ servers: opts.servers ?? [], meta: { pagination: { page: 1, per_page: 25, total_entries: (opts.servers ?? []).length } } });
    if (url.endsWith("/firewalls?label_selector=topics-ci-ledger%3D1")) return json({ firewalls: opts.box ? [opts.box] : [] });
    if (url.endsWith("/firewalls") && method === "POST") return json({ firewall: { id: 55, labels: body.labels } }, 201);
    if (url.includes("/firewalls/") && method === "PUT") return json({ firewall: { id: 55 } });
    if (url.endsWith("/v1/servers") && method === "POST") {
      if (opts.createLimit) return json({ error: { code: "resource_limit_exceeded", message: "server limit reached" } }, 403);
      if (opts.createFailsFor?.includes(body.server_type)) return json({ error: { code: "resource_unavailable", message: "error during placement" } }, 412);
      created.push(body);
      return json({ server: { id: 99, name: body.name, status: "initializing", created: new Date().toISOString(), labels: body.labels } }, 201);
    }
    if (url.includes("/v1/servers/") && method === "DELETE") return opts.deleteFails ? json({ error: { code: "locked", message: "x" } }, 423) : json({ action: { id: 1, status: "running" } });
    if (url.endsWith("/graphql")) return json({ data: { repository: { mergeQueue: { entries: { nodes: (opts.queue ?? []).map((enqueuedAt) => ({ enqueuedAt })) } } } } });
    if (url.endsWith("/registration-token")) return json({ token: "REG", expires_at: "2026-12-10T13:00:00Z" }, 201);
    if (url.includes("/actions/runners?per_page")) return json({ total_count: (opts.runners ?? []).length, runners: (opts.runners ?? []).map((r) => ({ os: "Linux", busy: false, labels: [], status: "offline", ...r })) });
    if (url.includes("/actions/runners/") && method === "DELETE") return new Response(null, { status: 204 });
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { f, calls, created };
}
const longWait = (now: number) => [new Date(now - 90 * M).toISOString()];

describe("tick against the API", () => {
  test("cx53 unavailable falls back to cpx62, and the price rides on the server", async () => {
    const c: Config = { ...cfg, typeNames: ["cx53", "cpx62"], types: [] };
    const api = fakeApi({ queue: longWait(NOW), createFailsFor: ["cx53"] });
    const a = await tick(c, "gh", NOW, false, api.f);
    expect(a.kind).toBe("create");
    expect(api.created).toHaveLength(1);
    const body = api.created[0] as { server_type: string; labels: Record<string, string>; public_net: { enable_ipv6: boolean }; firewalls: unknown[] };
    expect(body.server_type).toBe("cpx62");
    expect(body.labels["ci-dyn-price"]).toBe("180"); // 0.179 server + 0.001 IPv4, gross, from /pricing
    expect(body.public_net.enable_ipv6).toBe(false);
    expect(body.firewalls).toHaveLength(1);
  });
  test("a failure that is not capacity does not fall through to the next type", async () => {
    const api = fakeApi({ queue: longWait(NOW), createFailsFor: ["big", "alt"] });
    await expect(tick({ ...cfg, typeNames: ["big"], types: [] }, "gh", NOW, false, api.f)).rejects.toThrow("resource_unavailable");
  });
  test("403 resource_limit_exceeded: no exception, state file says the limit is reached", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ci-dyn-"));
    const stateFile = join(dir, "state.json");
    const api = fakeApi({ queue: longWait(NOW), createLimit: true });
    const a = await tick({ ...cfg, stateFile }, "gh", NOW, false, api.f);
    expect(a).toMatchObject({ kind: "none" });
    expect((a as { reason: string }).reason).toContain("limite raggiunto");
    const st = JSON.parse(await readFile(stateFile, "utf8"));
    expect(st.state).toBe("limit_reached");
    expect(st.reason).toContain("resource_limit_exceeded");
    await rm(dir, { recursive: true });
  });
  test("the state goes back to ok after a successful creation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ci-dyn-"));
    const stateFile = join(dir, "state.json");
    await tick({ ...cfg, stateFile }, "gh", NOW, false, fakeApi({ queue: longWait(NOW), createLimit: true }).f);
    expect(JSON.parse(await readFile(stateFile, "utf8")).state).toBe("limit_reached");
    const api = fakeApi({ queue: longWait(NOW) });
    const a = await tick({ ...cfg, stateFile }, "gh", NOW + M, false, api.f);
    expect(a.kind).toBe("create");
    expect(JSON.parse(await readFile(stateFile, "utf8")).state).toBe("ok");
    await rm(dir, { recursive: true });
  });
  test("dry run never writes to Hetzner and never asks for a runner token", async () => {
    const api = fakeApi({ queue: longWait(NOW) });
    const a = await tick(cfg, "gh", NOW, true, api.f);
    expect(a.kind).toBe("create");
    const writes = api.calls.filter((x) => x.method !== "GET" && !x.url.endsWith("/graphql"));
    expect(writes).toEqual([]);
  });
  test("price list down, queue empty, server up: the server is still deleted", async () => {
    const s = mkServer(5, NOW - 2 * H - 55 * M);
    const api = fakeApi({ servers: [s], pricingFails: true, box: { id: 55, labels: { "topics-ci-ledger": "1" } } });
    const a = await tick({ ...cfg, types: [] }, "gh", NOW, false, api.f);
    expect(a).toMatchObject({ kind: "delete", id: 5 });
    expect(api.calls.some((x) => x.method === "DELETE" && x.url.endsWith("/servers/5"))).toBe(true);
  });
  test("price list down with a long queue and no server: nothing is created", async () => {
    const api = fakeApi({ queue: longWait(NOW), pricingFails: true });
    const a = await tick({ ...cfg, types: [] }, "gh", NOW, false, api.f);
    expect(a).toMatchObject({ kind: "none", reason: "price list unavailable" });
    expect(api.created).toEqual([]);
  });
  test("closing writes the ledger BEFORE the delete, then deregisters only our runners", async () => {
    const s = mkServer(5, NOW - 2 * H - 55 * M);
    const api = fakeApi({ servers: [s], box: { id: 55, labels: { "topics-ci-ledger": "1" } }, runners: [{ id: 1, name: "ci-dynamic-1" }, { id: 2, name: "topics-permanent-node-1" }, { id: 3, name: "ci-dynamic-light-1" }, { id: 4, name: "ci-dynamic-2", status: "online" }] });
    const a = await tick(cfg, "gh", NOW, false, api.f);
    expect(a).toMatchObject({ kind: "delete", id: 5 });
    const order = api.calls.filter((x) => x.method !== "GET" && !x.url.endsWith("/graphql")).map((x) => `${x.method} ${x.url.split("/v1")[1] ?? x.url.split("/repos/")[1]}`);
    expect(order[0]).toBe("PUT /firewalls/55");
    expect(order[1]).toBe("DELETE /servers/5");
    expect(order.filter((o) => o.includes("actions/runners/"))).toEqual(["DELETE o/r/actions/runners/1", "DELETE o/r/actions/runners/3"]);
    const puts = api.calls.filter((x) => x.method === "PUT").map((x) => (x.body as { labels: Record<string, string> }).labels);
    expect(puts[0].spent).toBe("0"); // the intent, before the delete
    expect(puts[0].closing_id).toBe("5");
    const put = { labels: puts[1] };
    expect(put.labels.spent).toBe(String(3 * 177));
    expect(put.labels.closed).toBe("5");
  });
  test("a delete that fails raises an alert and throws", async () => {
    const hook: string[] = [];
    const s = mkServer(5, NOW - 55 * M);
    const api = fakeApi({ servers: [s], box: { id: 55, labels: { "topics-ci-ledger": "1" } }, deleteFails: true });
    const inner = api.f;
    const f = (async (u: string | URL | Request, i?: RequestInit) => {
      if (String(u).startsWith("https://hook.example")) {
        hook.push(String(i?.body));
        return new Response("ok");
      }
      return inner(u, i);
    }) as unknown as typeof fetch;
    await expect(tick({ ...cfg, alertUrl: "https://hook.example/x" }, "gh", NOW, false, f)).rejects.toThrow("locked");
    expect(hook.join()).toContain("FAILED");
  });
  test("runner deregistration works on its own and counts what it removed", async () => {
    const api = fakeApi({ runners: [{ id: 1, name: "ci-dynamic-0" }, { id: 2, name: "other-1" }, { id: 4, name: "ci-dynamic-9", status: "online" }] });
    expect(await removeRunners(cfg, "gh", api.f)).toBe(1);
  });
  test("alert always reaches stderr and posts to the webhook when set", async () => {
    const seen: string[] = [];
    const f = (async (_u: string | URL | Request, i?: RequestInit) => {
      seen.push(String(i?.body));
      return new Response("ok");
    }) as unknown as typeof fetch;
    await alert({ ...cfg, alertUrl: "https://hook.example/x" }, "boom", f);
    expect(seen[0]).toContain("boom");
  });
});

describe("recipe and configuration", () => {
  test("cloud-init registers with the prefix of its own, with no remove token and no name of a machine", () => {
    const ci = cloudInit(cfg, "REGTOKEN");
    expect(ci).toContain("RUNNER_PREFIX=ci-dynamic");
    expect(ci).toContain("REG_TOKEN=REGTOKEN");
    expect(ci).toContain("deploy/dynamic-ci/bootstrap.sh");
    expect(ci).not.toContain("REMOVE_TOKEN");
    expect(ci).not.toContain("topics-permanent-node");
  });
  test("types, budget and the prefix come from the environment", () => {
    const c = configFromEnv({ CI_REPO: "o/r", HCLOUD_TOKEN: "t", HCLOUD_LOCATION: "l", HCLOUD_SERVER_TYPES: "a, b" });
    expect(c.typeNames).toEqual(["a", "b"]);
    expect(c.budget).toBe(31.51);
    expect(c.queueDepth).toBe(4);
    expect(configFromEnv({ CI_REPO: "o/r", HCLOUD_TOKEN: "t", HCLOUD_LOCATION: "l", HCLOUD_SERVER_TYPES: "a", CI_DYNAMIC_QUEUE_DEPTH: "7" }).queueDepth).toBe(7);
    expect(c.runnerPrefix).toBe("ci-dynamic");
    expect(() => configFromEnv({ CI_REPO: "o/r", HCLOUD_TOKEN: "t", HCLOUD_LOCATION: "l", HCLOUD_SERVER_TYPES: " , " })).toThrow();
  });
});

describe("the shut-down window follows the real rhythm of the scheduler", () => {
  const tight = { ...cfg, budget: 0.5 };
  // The month is almost spent, so the next hour does not fit.
  const T0 = T("2026-12-31T08:00:00Z");
  const run = (createdMinAgo: number, gapMin: number) =>
    decide({
      queue: queueWaiting(T0, 120),
      servers: [mkServer(1, T0 - createdMinAgo * M)],
      ledger: { month: "2026-12", spent: 0, day: "2026-12-31", daySpent: 0, closed: 0, lastTick: T0 - gapMin * M },
      now: T0,
      cfg: { ...tight, tickMin: 5 },
    });
  test("a run 48 minutes after the previous one deletes while the hour still has 30 minutes", () => {
    expect(run(30, 48).kind).toBe("delete");
  });
  test("a run 63 minutes after the previous one deletes while the hour still has 50 minutes", () => {
    expect(run(10, 63).kind).toBe("delete");
  });
  test("with a fast scheduler the same server is not deleted far from the hour end, only drained", () => {
    expect(run(30, 5).kind).toBe("drain");
  });
});

describe("a delete that failed keeps the server in the count", () => {
  test("only the intent is written before the delete, the cost is folded after it succeeds", async () => {
    const s = mkServer(5, NOW - 2 * H - 55 * M);
    const api = fakeApi({ servers: [s], box: { id: 55, labels: { "topics-ci-ledger": "1" } }, deleteFails: true });
    await expect(tick(cfg, "gh", NOW, false, api.f)).rejects.toThrow("locked");
    const puts = api.calls.filter((x) => x.method === "PUT").map((x) => (x.body as { labels: Record<string, string> }).labels);
    expect(puts).toHaveLength(1);
    expect(puts[0].closing_id).toBe("5");
    expect(puts[0].spent).toBe("0");
    expect(puts[0].closed).toBe("0");
  });
  test("the next day it is still counted and, with a full queue and no budget, the delete is tried again", () => {
    const s = mkServer(5, T("2026-12-30T22:10:00Z"));
    const day2 = T("2026-12-31T20:00:00Z");
    const ledger: Ledger = { month: "2026-12", spent: 29000, day: "2026-12-30", daySpent: 0, closed: 0, lastTick: day2 - 5 * M, closing: { id: 5, created: Date.parse(s.created), at: T("2026-12-30T23:00:00Z"), price: 177 } };
    expect(spendOf(ledger, [s], day2, cfg).monthSpent).toBeGreaterThan(29000);
    const a = decide({ queue: queueWaiting(day2, 120), servers: [s], ledger, now: day2, cfg });
    expect(a).toMatchObject({ kind: "delete", id: 5 });
    expect((a as { reason: string }).reason).toContain("retry");
  });
  test("a retry is not forced while the budget still holds the server and the queue is full", () => {
    const s = mkServer(5, NOW - 30 * M);
    const ledger: Ledger = { month: "2026-12", spent: 0, day: "2026-12-10", daySpent: 0, closed: 0, lastTick: NOW - 5 * M, closing: { id: 5, created: Date.parse(s.created), at: NOW - 40 * M, price: 177 } };
    expect(decide({ queue: queueWaiting(NOW, 120), servers: [s], ledger, now: NOW, cfg }).kind).toBe("none");
  });
  test("a delete that succeeded but whose ledger write was lost is folded at the next run", async () => {
    const created = NOW - 2 * H - M;
    const at = NOW - 10 * M;
    const labels = { "topics-ci-ledger": "1", month: "2026-12", spent: "0", day: "2026-12-10", day_spent: "0", closed: "0", closing_id: "5", closing_created: String(Math.floor(created / 1000)), closing_at: String(Math.floor(at / 1000)), closing_price: "177" };
    const api = fakeApi({ servers: [], box: { id: 55, labels }, queue: [] });
    await tick(cfg, "gh", NOW, false, api.f);
    const last = api.calls.filter((x) => x.method === "PUT").at(-1)?.body as { labels: Record<string, string> };
    expect(last.labels.spent).toBe(String(2 * 177)); // created 2h01 before now, ended 10 minutes ago: 2 started hours
    expect(last.labels.closed).toBe("5");
    expect(last.labels.closing_id).toBeUndefined();
  });
});

describe("runners and a server that never joins", () => {
  test("a runner with our prefix that is still online is never removed", async () => {
    const api = fakeApi({ runners: [{ id: 1, name: "ci-dynamic-1", status: "online" }, { id: 2, name: "ci-dynamic-2" }] });
    expect(await removeRunners(cfg, "gh", api.f)).toBe(1);
    const deleted = api.calls.filter((x) => x.method === "DELETE").map((x) => x.url.split("/").pop());
    expect(deleted).toEqual(["2"]);
  });
  test("30 minutes after creation with no runner online the server is deleted", () => {
    const s = mkServer(8, NOW - 31 * M);
    const a = decide({ queue: queueWaiting(NOW, 120), servers: [s], ledger: empty, now: NOW, onlineRunners: 0, cfg });
    expect(a).toMatchObject({ kind: "delete", id: 8 });
    expect((a as { reason: string }).reason).toContain("no runner online");
  });
  test("it waits while the boot time is not over, or when a runner is online", () => {
    expect(decide({ queue: queueWaiting(NOW, 120), servers: [mkServer(8, NOW - 20 * M)], ledger: empty, now: NOW, onlineRunners: 0, cfg }).kind).toBe("none");
    expect(decide({ queue: queueWaiting(NOW, 120), servers: [mkServer(8, NOW - 40 * M)], ledger: empty, now: NOW, onlineRunners: 3, cfg }).kind).toBe("none");
  });
  test("tick reads the online runners from GitHub, deletes and warns", async () => {
    const warned: string[] = [];
    const api = fakeApi({ servers: [mkServer(8, NOW - 35 * M)], box: { id: 55, labels: { "topics-ci-ledger": "1" } }, queue: longWait(NOW), runners: [{ id: 1, name: "ci-dynamic-1" }] });
    const f = (async (u: string | URL | Request, i?: RequestInit) => {
      if (String(u).startsWith("https://hook.example")) {
        warned.push(String(i?.body));
        return new Response("ok");
      }
      return api.f(u, i);
    }) as unknown as typeof fetch;
    const a = await tick({ ...cfg, alertUrl: "https://hook.example/x" }, "gh", NOW, false, f);
    expect(a).toMatchObject({ kind: "delete", id: 8 });
    expect(warned.join()).toContain("no runner online");
  });
});

describe("prices come from Hetzner", () => {
  test("gross hourly price plus the IPv4 address, at our location, in the order of the names", async () => {
    const types = await resolveTypes({ ...cfg, typeNames: ["cpx62", "cx53", "missing"], location: "loc" }, fakeApi().f);
    expect(types.map((t) => t.name)).toEqual(["cpx62", "cx53"]);
    expect(types[0].hourly).toBeCloseTo(0.18, 6);
    expect(types[1].hourly).toBeCloseTo(0.177, 6);
  });
  test("a location the types are not priced in is an error, not a free server", async () => {
    await expect(resolveTypes({ ...cfg, location: "nowhere" }, fakeApi().f)).rejects.toThrow();
  });
});

describe("scheduler", () => {
  test("the timer interval is the configured tick", () => {
    expect(timerUnit(7)).toContain("OnUnitActiveSec=7min");
    expect(timerUnit(7)).toContain("OnBootSec=7min");
  });
});
