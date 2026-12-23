/**
 * @covers KANBAN-CLOUD-PACE-01
 * Every cloud launch chooses over all the accounts: in proportion to their room, counting the
 * sessions alive and in flight, and never on one the pace holds. The queue's brake is the same
 * choice, so it waits only when no account may take a session.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cloudHoldReason, cloudLaunchAccounts, cloudPace, cloudSeats } from "../../usage/cloud-pace";
import type { QuotaHistorySample } from "../../usage/person-usage";
import { setCloudApiBase } from "./api";
import { createCloudAccountRotation, type AccountQuota } from "./accounts";
import { createCloudNodeClient } from "./node";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => setCloudApiBase(null));

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const body = (n: number) => ({ originTaskId: `${n}`.padStart(8, "0"), text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/armonia/topics-app", baseBranch: "main" });

interface Account {
  /** Weekly percent three hours ago and now, as the history has it; absent = no history. */
  history?: [number, number];
  /** What the account's own token reads now; null = unreadable. */
  live: AccountQuota | null;
}

const flat = (used: number): Account => ({ history: [used, used], live: { fiveHour: 10, sevenDay: used } });
const burning = (from: number, to: number): Account => ({ history: [from, to], live: { fiveHour: 10, sevenDay: to } });

function setup(accounts: Record<string, Account>, opts: { priority?: number; resetInHours?: number } = {}) {
  const names = Object.keys(accounts);
  const resetsAtMs = NOW + (opts.resetInHours ?? 100) * HOUR;
  const samples: QuotaHistorySample[] = [3, 2, 1, 0].map((h) => {
    const read = names.flatMap((n) => (accounts[n]!.history ? [[`claude|${n}|7d`, accounts[n]!.history!] as const] : []));
    return {
      t: Math.floor((NOW - h * HOUR) / 1000),
      s: Object.fromEntries(read.map(([key, [from, to]]) => [key, from + ((to - from) * (3 - h)) / 3])),
      r: Object.fromEntries(read.map(([key]) => [key, Math.floor(resetsAtMs / 1000)])),
    };
  });
  let clock = NOW;
  const launches: string[] = [];
  const api = {
    defaultEnvironmentId: async (account?: string) => ({ id: `env-${account}`, account: account ?? null }),
    createSession: async (_s: unknown, account?: string) => { launches.push(account ?? "?"); return `session-${launches.length}`; },
  };
  const rotation = createCloudAccountRotation({
    accounts: () => names.map((name, i) => ({ name, label: null, priority: 10 - i })),
    quotaOf: (name) => { const q = accounts[name]!.live; return q && { weekResetsAtMs: resetsAtMs, ...q }; },
    now: () => clock,
  });
  const pace = () => cloudPace(samples, NOW);
  const node = createCloudNodeClient({
    api: api as never, repoPathOfTask: () => null, rotation, now: () => clock,
    chooseAccounts: (_taskId, candidates, loadOf) =>
      cloudLaunchAccounts(pace(), cloudSeats(rotation.rows(() => 0), loadOf).filter((s) => candidates.includes(s.name)), opts.priority ?? 2, false, NOW),
  });
  let n = 0;
  return {
    node, launches,
    launch: () => node.createRun({ body: body(++n) }),
    tick: (ms: number) => { clock += ms; },
    count: () => Object.fromEntries(names.map((name) => [name, launches.filter((l) => l === name).length])),
    hold: () => cloudHoldReason(pace(), cloudSeats(rotation.rows(() => 0), node.loadOf), NOW),
  };
}

describe("the account of each cloud launch", () => {
  test("six launches in a row spread in proportion to each account's room", async () => {
    // 60, 40 and 20 points left, same renewal: 3 to 2 to 1.
    const t = setup({ a: flat(40), b: flat(60), c: flat(80) });
    for (let i = 0; i < 6; i++) await t.launch();
    expect(t.count()).toEqual({ a: 3, b: 2, c: 1 });
  });

  test("first account over its pace, second under: the session opens on the second, and the queue is not held", async () => {
    const t = setup({ a: burning(40, 60), b: flat(10) });
    expect(t.hold()).toBeNull();
    await t.launch();
    expect(t.launches).toEqual(["b"]);
  });

  test("sessions just started are counted: the account stops before its pace, not after the burn shows", async () => {
    // 1 point an hour with one old session, 4.35 allowed: that session plus three young ones fit, a fifth does not.
    const t = setup({ a: burning(10, 13) }, { resetInHours: 20 });
    await t.launch();
    t.tick(31 * 60_000);
    for (let i = 0; i < 3; i++) await t.launch();
    const err = await t.launch().catch((e) => e);
    expect(err.reason).toBe("cloud_quota");
    expect(t.launches).toEqual(["a", "a", "a", "a"]);
    expect(t.hold()).toContain("a: al limite del ritmo con 3 sessioni appena partite");
  });

  test("two launches at once never both take an account's last room", async () => {
    // `a` has room for one new session on top of its old one; `b` has little quota but is under pace.
    const t = setup({ a: burning(10, 13), b: flat(90) }, { resetInHours: 40 });
    await t.launch();
    t.tick(31 * 60_000);
    await Promise.all([t.launch(), t.launch()]);
    expect(t.launches.slice(1).sort()).toEqual(["a", "b"]);
  });

  test("an account that runs out drops out at the next launch", async () => {
    const accounts = { a: flat(10), b: flat(60) };
    const t = setup(accounts);
    await t.launch();
    accounts.a.live = { fiveHour: 10, sevenDay: 96 };
    await t.launch();
    expect(t.launches).toEqual(["a", "b"]);
  });

  test("an idle account the history never sampled is measured by its live reading", async () => {
    const t = setup({ a: burning(40, 60), idle: { live: { fiveHour: 0, sevenDay: 0 } } });
    await t.launch();
    expect(t.launches).toEqual(["idle"]);
  });

  test("an account nobody can measure is never preferred, and opens nothing when the measured ones are held", async () => {
    const unread: Account = { live: null };
    const preferred = setup({ unread, b: flat(90) });
    await preferred.launch();
    expect(preferred.launches).toEqual(["b"]);
    const held = setup({ unread, b: burning(40, 60) });
    expect(held.hold()).toContain("unread: uso non misurabile");
    expect((await held.launch().catch((e) => e)).reason).toBe("cloud_quota");
  });

  test("nothing measurable at all: the rotation's order, as before", async () => {
    const t = setup({ a: { live: null }, b: { live: null } });
    expect(t.hold()).toBeNull();
    await t.launch();
    expect(t.launches).toEqual(["a"]);
  });

  test("only one open account and it is over: the cloud waits", async () => {
    const t = setup({ a: burning(40, 60), spent: { history: [99, 99], live: { fiveHour: 10, sevenDay: 99 } } });
    expect(t.hold()).toContain("a: sopra il ritmo");
    expect((await t.launch().catch((e) => e)).reason).toBe("cloud_quota");
    expect(t.launches).toEqual([]);
  });

  test("nobody usable: the reason names each account and when the first reopens", () => {
    const t = setup({ a: burning(40, 60), b: { history: [20, 20], live: { fiveHour: 97, sevenDay: 20, resetsAtMs: NOW + HOUR } } });
    const reason = t.hold();
    expect(reason).toContain("a: sopra il ritmo (brucia 6.7 punti all'ora, ne può spendere 0.4)");
    expect(reason).toContain("b: quota di 5 ore esaurita");
    expect(reason).toContain("Il primo si riapre entro");
  });

  test("an urgent card passes when every account is over, in order of room", async () => {
    const t = setup({ a: burning(50, 70), b: burning(40, 60) }, { priority: 4 });
    await t.launch();
    expect(t.launches).toEqual(["b"]);
  });
});
