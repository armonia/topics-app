/**
 * @covers KANBAN-CLOUD-PACE-01
 * Every cloud launch chooses over all the accounts: in proportion to their room, counting the
 * sessions alive and in flight, and never on one the pace holds. The queue's brake is the same
 * choice, so it waits only when no account may take a session.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudHoldReason, cloudLaunchAccounts, cloudPace, cloudSeats } from "../../usage/cloud-pace";
import type { QuotaHistorySample } from "../../usage/person-usage";
import { CloudRepoAccessError, setCloudApiBase } from "./api";
import { createCloudAccountRotation, listSwitcherCloudAccounts, type AccountQuota, type SwitcherAccount } from "../../../scripts/lib/auth/accounts";
import { createCloudNodeClient } from "./node";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => setCloudApiBase(null));

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-26T12:00:00Z");
const SLUG = "armonia/topics-app";
const body = (n: number) => ({ originTaskId: `${n}`.padStart(8, "0"), text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/armonia/topics-app", baseBranch: "main" });

interface Account {
  /** Weekly percent three hours ago and now, as the history has it; absent = no history. */
  history?: [number, number];
  /** What the account's own token reads now; null = unreadable. */
  live: AccountQuota | null;
  /** The history of this account stopped this many hours ago. */
  stoppedHoursAgo?: number;
}

const flat = (used: number): Account => ({ history: [used, used], live: { fiveHour: 10, sevenDay: used } });
const burning = (from: number, to: number): Account => ({ history: [from, to], live: { fiveHour: 10, sevenDay: to } });

interface Options {
  priority?: number;
  resetInHours?: number;
  /** The shape the real history has: readings with no `r` (reset) field. */
  noResets?: boolean;
  /** Sessions alive on an account since before the test, too old to be young. */
  oldSessions?: Record<string, number>;
  /** Where the rotation reads its accounts from; default: the names given, in order of priority. */
  list?: () => SwitcherAccount[];
}

function setup(accounts: Record<string, Account>, opts: Options = {}) {
  const names = Object.keys(accounts);
  const resetsAtMs = NOW + (opts.resetInHours ?? 100) * HOUR;
  const samples: QuotaHistorySample[] = names.flatMap((n) => {
    const { history, stoppedHoursAgo = 0 } = accounts[n]!;
    if (!history) return [];
    const [from, to] = history;
    const key = `claude|${n}|7d`;
    return [3, 2, 1, 0].map((h) => ({
      t: Math.floor((NOW - (h + stoppedHoursAgo) * HOUR) / 1000),
      s: { [key]: from + ((to - from) * (3 - h)) / 3 },
      ...(opts.noResets ? {} : { r: { [key]: Math.floor(resetsAtMs / 1000) } }),
    }));
  }).sort((x, y) => x.t - y.t);
  let clock = NOW;
  const launches: string[] = [];
  /** Accounts whose GitHub app does not reach the repository: they say so at the launch. */
  const refusing = new Set<string>();
  const api = {
    defaultEnvironmentId: async (account?: string) => ({ id: `env-${account}`, account: account ?? null }),
    createSession: async (_s: unknown, account?: string) => {
      if (refusing.has(account ?? "")) throw new CloudRepoAccessError(`GitHub repository access check failed for ${SLUG}`, account ?? null);
      launches.push(account ?? "?");
      return `session-${launches.length}`;
    },
  };
  const rotation = createCloudAccountRotation({
    accounts: opts.list ?? (() => names.map((name, i) => ({ name, label: null, priority: 10 - i }))),
    quotaOf: (name) => { const q = accounts[name]!.live; return q && { weekResetsAtMs: resetsAtMs, ...q }; },
    now: () => clock,
  });
  const pace = () => cloudPace(samples, NOW);
  type LoadOf = (name: string) => { live: number; young: number };
  const withOld = (loadOf: LoadOf): LoadOf => (name) => {
    const load = loadOf(name);
    return { ...load, live: load.live + (opts.oldSessions?.[name] ?? 0) };
  };
  // The brake, wired as `boot/dispatch-prep.ts` wires it.
  const hold = (): string | null => cloudHoldReason(pace(), cloudSeats(rotation.rows(() => 0), withOld(node.loadOf), (name) => node.repoRefusedUntil?.(name, SLUG) ?? null), NOW);
  const node = createCloudNodeClient({
    api: api as never, repoPathOfTask: () => null, rotation, now: () => clock,
    chooseAccounts: (_taskId, candidates, loadOf) =>
      cloudLaunchAccounts(pace(), cloudSeats(rotation.rows(() => 0), withOld(loadOf)).filter((s) => candidates.includes(s.name)), opts.priority ?? 2, false, NOW),
    waitReason: () => hold(),
  });
  let n = 0;
  return {
    node, launches, refusing, hold,
    launch: () => node.createRun({ body: body(++n) }),
    tick: (ms: number) => { clock += ms; },
    count: () => Object.fromEntries(names.map((name) => [name, launches.filter((l) => l === name).length])),
  };
}

describe("the account of each cloud launch", () => {
  test("six launches in a row spread in proportion to each account's room", async () => {
    // 60, 40 and 20 points left, same renewal: 3 to 2 to 1. It is 20 h away, so the pace holds six sessions.
    const t = setup({ a: flat(40), b: flat(60), c: flat(80) }, { resetInHours: 20 });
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
    expect(err.reason).toBe("cloud_wait");
    expect(t.launches).toEqual(["a", "a", "a", "a"]);
    expect(t.hold()).toContain("a: al limite del ritmo con 3 sessioni appena partite");
  });

  test("two launches at once never both take an account's last room", async () => {
    // `a` has room for one new session on top of its old one; `b` has little quota but is under pace.
    const t = setup({ a: burning(10, 13), b: flat(65) }, { resetInHours: 40 });
    await t.launch();
    t.tick(31 * 60_000);
    await Promise.all([t.launch(), t.launch()]);
    expect(t.launches.slice(1).sort()).toEqual(["a", "b"]);
  });

  test("an account that runs out drops out at the next launch", async () => {
    const accounts = { a: flat(10), b: flat(60) };
    const t = setup(accounts, { resetInHours: 20 });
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

  test("an account nobody can measure is used only after the measured ones", async () => {
    const unread: Account = { live: null };
    const preferred = setup({ unread, b: flat(90) });
    await preferred.launch();
    expect(preferred.launches).toEqual(["b"]);
    const alone = setup({ unread, b: burning(40, 60) });
    expect(alone.hold()).toBeNull();
    await alone.launch();
    expect(alone.launches).toEqual(["unread"]);
  });

  test("a history stopped for hours cannot judge the pace: the account comes after the judged ones", async () => {
    const stale: Account = { history: [10, 10], stoppedHoursAgo: 4, live: { fiveHour: 0, sevenDay: 0 } };
    const t = setup({ stale, b: flat(80) });
    await t.launch();
    expect(t.launches).toEqual(["b"]);
    // The usage read answering 429 too: still usable when nobody judged can take the card.
    const dark = setup({ dark: { ...stale, live: null }, b: burning(40, 60) });
    await dark.launch();
    expect(dark.launches).toEqual(["dark"]);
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
    expect((await t.launch().catch((e) => e)).reason).toBe("cloud_wait");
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

  test("a history with no reset field is judged against the renewal the account reports", () => {
    const t = setup({ a: burning(40, 60) }, { noResets: true, resetInHours: 24 });
    expect(t.hold()).toContain("a: sopra il ritmo");
  });

  test("the renewal the account reports beats the one deduced from the history", async () => {
    // The history says both renew in 150 h; the token of `b` says 20 h.
    const t = setup({ a: flat(50), b: { history: [50, 50], live: { fiveHour: 10, sevenDay: 50, weekResetsAtMs: NOW + 20 * HOUR } } }, { resetInHours: 150 });
    await t.launch();
    expect(t.launches).toEqual(["b"]);
  });
});

describe("the brake and the launch see the same candidates", () => {
  test("an account that refuses the repository is out for the brake too, and the wait says both reasons", async () => {
    const t = setup({ x: flat(10), y: burning(40, 60) });
    t.refusing.add("x");
    // The first launch learns the refusal: `y` is held by its pace, so the card waits, it does not leave the cloud.
    expect((await t.launch().catch((e) => e)).reason).toBe("cloud_wait");
    expect(t.hold()).toContain("y: sopra il ritmo");
    expect(t.hold()).toContain("x: l'app GitHub non raggiunge il repository");
    const again = await t.launch().catch((e) => e);
    expect(again.reason).toBe("cloud_wait");
    expect(again.message).toBe(t.hold()!);
    expect(t.launches).toEqual([]);
  });

  test("every account refusing the repository is not a wait: the launch still answers that", async () => {
    const t = setup({ x: flat(10), y: flat(20) });
    t.refusing.add("x").add("y");
    expect((await t.launch().catch((e) => e)).reason).toBe("cloud_repo");
    expect(t.hold()).toBeNull();
  });

  test("a session is priced on the same accounts for both, the spent ones included", async () => {
    // `e` is out on its 5-hour window, but its four old sessions are what makes a session cheap.
    const e: Account = { history: [10, 14], live: { fiveHour: 97, sevenDay: 14 } };
    const t = setup({ a: burning(10, 13), e }, { resetInHours: 40, oldSessions: { a: 1, e: 4 } });
    await t.launch();
    expect(t.hold()).toBeNull();
    await t.launch();
    expect(t.launches).toEqual(["a", "a"]);
  });

  test("room gone between the brake and the launch: the card waits with the real reason", async () => {
    const accounts = { a: flat(10), b: burning(40, 60) };
    const t = setup(accounts);
    expect(t.hold()).toBeNull();
    accounts.a.live = { fiveHour: 97, sevenDay: 10 };
    const err = await t.launch().catch((e) => e);
    expect(err.reason).toBe("cloud_wait");
    expect(err.message).toContain("a: quota di 5 ore esaurita");
    expect(err.message).toContain("b: sopra il ritmo");
  });
});

/** A switcher directory as it is on disk: a login per account, and the `.billing` files given. */
function switcherDir(names: string[], billing: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "switcher-"));
  names.forEach((name, i) => {
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ claudeAiOauth: { scopes: ["user:profile", "user:sessions:claude_code"] } }));
    writeFileSync(join(dir, `${name}.priority`), String(10 - i));
  });
  for (const [name, content] of Object.entries(billing)) writeFileSync(join(dir, `${name}.billing`), content);
  return dir;
}

/** The record the switcher's proxy writes (`status`, `invoiceUrl`, `since`, `checkedAt`). */
const cancelled = JSON.stringify({ status: "canceled", invoiceUrl: "https://claude.ai/settings/billing/o?action=pay_overdue_invoice", since: NOW - 48 * HOUR, checkedAt: NOW });

describe("an account with a payment block", () => {
  const run = async (names: Record<string, Account>, billing: Record<string, string>, body: (t: ReturnType<typeof setup>) => Promise<void>) => {
    const dir = switcherDir(Object.keys(names), billing);
    try { await body(setup(names, { list: () => listSwitcherCloudAccounts(dir), resetInHours: 20 })); } finally { rmSync(dir, { recursive: true }); }
  };

  test("with more room than anybody it is never chosen", async () => {
    await run({ gone: flat(0), a: flat(50) }, { gone: cancelled }, async (t) => {
      expect(t.hold()).toBeNull();
      await t.launch();
      await t.launch();
      expect(t.launches).toEqual(["a", "a"]);
    });
  });

  test("it does not open the brake, neither with its room nor with its renewal date", async () => {
    const gone: Account = { history: [41, 41], live: { fiveHour: 0, sevenDay: 41, weekResetsAtMs: NOW + 2 * HOUR } };
    await run({ gone, a: burning(40, 60) }, { gone: cancelled }, async (t) => {
      expect(t.hold()).toContain("a: sopra il ritmo");
      expect(t.hold()).toContain("gone: abbonamento non pagato o disdetto");
      expect((await t.launch().catch((e) => e)).reason).toBe("cloud_wait");
      expect(t.launches).toEqual([]);
    });
  });

  test("a file that does not parse leaves a normal account, and says so once", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run({ broken: flat(10), a: flat(50) }, { broken: "{not json" }, async (t) => {
        await t.launch();
        await t.launch();
        expect(t.launches[0]).toBe("broken");
        expect(warn.mock.calls.filter((c) => String(c[0]).includes("broken.billing"))).toHaveLength(1);
      });
    } finally { warn.mockRestore(); }
  });
});

describe("a usage read that fails", () => {
  test("keeps the last renewal read until it has passed", () => {
    let clock = NOW;
    let read: AccountQuota | null = { fiveHour: 10, sevenDay: 20, weekResetsAtMs: NOW + 20 * HOUR };
    const rotation = createCloudAccountRotation({ accounts: () => [{ name: "a", label: null, priority: 0 }], quotaOf: () => read, now: () => clock });
    const renewal = () => rotation.rows(() => 0)[0]!.weekResetsAtMs;
    expect(renewal()).toBe(NOW + 20 * HOUR);
    read = null;
    expect(renewal()).toBe(NOW + 20 * HOUR);
    clock = NOW + 21 * HOUR;
    expect(renewal()).toBeNull();
  });
});
