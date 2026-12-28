/**
 * The Usage page's one reading: the four views and the total are the same
 * points, what has no name has a row, a closed day is counted once.
 * @covers USAGE-40
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QUOTA_USE_DAYS, QUOTA_USE_VIEWS, againstUsual, wholeShares, type QuotaUse } from "../../shared/quota-use";
import { quotaUseDb, quotaUseSeed } from "../../tests/helpers/quota-use-db";
import type { QuotaHistorySample } from "./person-usage";
import { modelKey, quotaUse, type QuotaUseBook, type QuotaUseOptions } from "./quota-use";
import { dayStoreAt } from "./quota-use-days";
import { setQuotaUseRunnerForTests, sharedQuotaUse, QUOTA_USE_TTL_MS } from "./quota-use-shared";

const scratch = mkdtempSync(join(tmpdir(), "quota-use-test-"));
afterAll(() => { setQuotaUseRunnerForTests(); rmSync(scratch, { recursive: true, force: true }); });

const H = 3_600_000;
const D = 24 * H;
/** Thursday 24 December 2026, 12:40 UTC. */
const NOW = Date.parse("2026-12-24T12:40:00Z");
const TODAY = Date.parse("2026-12-24T00:00:00Z");
let files = 0;
function history(lines: Array<[number, Record<string, number>]>): string {
  const file = join(scratch, `h${files++}.jsonl`);
  const rows: QuotaHistorySample[] = lines.map(([t, s]) => ({ t: t / 1000, s: Object.fromEntries(Object.entries(s).map(([a, v]) => [`claude|${a}|7d`, v])) }));
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
  return file;
}
const count = (db: ReturnType<typeof quotaUseDb>, historyFile: string, o: QuotaUseOptions = {}) =>
  quotaUse(db, { now: NOW, timeZone: "UTC", historyFile, listTranscripts: () => [], worktreesRoot: "/wt", ...o });
const thousandths = (n: number) => Math.round(n * 1000);
function sameTotals(book: QuotaUseBook): void {
  for (const days of QUOTA_USE_DAYS) {
    for (const view of QUOTA_USE_VIEWS) {
      const rows = book[days].views[view];
      expect(rows.reduce((s, r) => s + thousandths(r.points), 0), `${days} ${view}`).toBe(thousandths(book[days].total));
      for (const r of rows) expect(r.parts.length === 0 || r.parts.reduce((s, p) => s + thousandths(p.points), 0) === thousandths(r.points), `${days} ${view} ${r.key}`).toBe(true);
    }
  }
}
const row = (u: QuotaUse, view: "project" | "account" | "model" | "person", name: string) => u.views[view].find((r) => r.name === name);

/** Two people, two projects, two accounts, one hour nobody saw, thirds that do not divide. */
function world() {
  const db = quotaUseDb();
  const s = quotaUseSeed(db);
  s.person("p1", "Persona A");
  s.person("p2", "Persona B");
  s.project("/w/acme-web");
  s.project("/w/acme-api");
  const web = s.chat("web", "/w/acme-web");
  const api = s.chat("api", "/w/acme-api", { automatic: true });
  const loose = s.chat("loose", null);
  s.ask(web, "p1", "Rifai i prezzi", TODAY + 9 * H);
  s.ask(api, "p2", "Controlla i pagamenti", TODAY + 9 * H);
  for (const [sk, n] of [[web, 3], [api, 2], [loose, 2]] as const) s.call(sk, "claude-opus-5-5", n * 1000, TODAY + 9 * H + 60_000);
  s.call(web, "claude-opus-5-5[1m]", 1000, TODAY - D + 9 * H);
  s.call(web, "claude-sonnet-5-5", 7000, TODAY - 10 * D + 9 * H);
  s.call(web, "gpt-5.5", 900_000, TODAY + 9 * H + 60_000);
  const file = history([
    [TODAY - 10 * D + 8 * H, { a: 0, b: 50 }], [TODAY - 10 * D + 9.5 * H, { a: 3, b: 51 }],
    [TODAY - D + 9.5 * H, { a: 10, b: 60 }], [TODAY + 9.5 * H, { a: 20, b: 2 }], [TODAY + 11.5 * H, { a: 21, b: 2 }],
  ]);
  return { db, file };
}

describe("one reading, four views", () => {
  test("every view and every open row add up to the total, in all three windows", () => {
    const { db, file } = world();
    const book = count(db, file);
    sameTotals(book);
    expect(book[1].total).toBe(13); // 10 on a, 2 after b's reset, 1 in the hour nobody saw
    expect(book[7].total).toBe(29);
    expect(book[30].total).toBe(33);
  });

  test("what cannot be named has its own row, last, and is never spread over the others", () => {
    const { db, file } = world();
    const u = count(db, file)[1];
    expect(u.views.project.slice(-2).map((r) => [r.kind, r.key])).toEqual([["none", null], ["unseen", null]]);
    expect(u.views.project.at(-1)!.points).toBe(1);
    expect(u.views.person.at(-1)!.kind).toBe("unseen");
    // 12 points over 7 parts of weight: the project-less chat had 2 of them.
    expect(u.views.project.at(-2)!.points).toBeCloseTo(24 / 7, 2);
  });

  test("a GPT turn takes nothing from a Claude week, and a model has one name", () => {
    const { db, file } = world();
    const u = count(db, file)[7];
    expect(u.views.model.map((r) => r.key)).toEqual(["claude-opus-5-5", null]);
    expect(modelKey("us.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("claude-haiku-4-5");
    expect(modelKey("claude-code:claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
    expect(modelKey("  ")).toBeNull();
  });

  test("an account opens on this week and on what came before its reset", () => {
    const { db, file } = world();
    const b = row(count(db, file)[7], "account", "b")!;
    expect(b.parts.map((p) => [p.kind, p.points])).toEqual([["current", 2], ["before", 9]]);
    expect(b.calls).toBeNull();
  });

  test("a project opens on hand and automatic work, a person on the requests", () => {
    const { db, file } = world();
    const u = count(db, file)[1];
    expect(row(u, "project", "acme-api")!.parts.map((p) => p.kind)).toEqual(["auto"]);
    expect(row(u, "project", "acme-web")!.parts.map((p) => p.kind)).toEqual(["hand"]);
    expect(row(u, "project", "acme-web")!.chats).toMatchObject([{ topicId: "web", title: "chat web" }]);
    expect(row(u, "person", "Persona A")!.parts).toMatchObject([{ kind: "request", name: "Rifai i prezzi" }]);
  });

  test("a list longer than four closes with how many are left", () => {
    const db = quotaUseDb();
    const s = quotaUseSeed(db);
    s.person("p1", "Persona A");
    const sk = s.chat("c", null);
    for (let i = 0; i < 6; i++) { s.ask(sk, "p1", `richiesta ${i}`, TODAY + H + i * 60_000); s.call(sk, "claude-opus-5-5", 1000 * (i + 1), TODAY + H + i * 60_000 + 1000); }
    const u = count(db, history([[TODAY, { a: 0 }], [TODAY + 1.5 * H, { a: 10 }]]))[1];
    expect(u.views.person[0]!.parts.map((p) => [p.kind, p.count])).toEqual([["request", 1], ["request", 1], ["request", 1], ["rest", 3]]);
    sameTotals(count(db, history([[TODAY, { a: 0 }], [TODAY + 1.5 * H, { a: 10 }]])));
  });

  test("a false zero does not charge the week again", () => {
    const db = quotaUseDb();
    const u = count(db, history([[TODAY, { a: 55 }], [TODAY + H, { a: 0 }], [TODAY + H + 60_000, { a: 56 }]]))[1];
    expect(u.total).toBe(1);
  });
});

describe("not read is not zero", () => {
  test("no history: `read` is false and nothing is a number", () => {
    const u = count(quotaUseDb(), join(scratch, "missing.jsonl"))[7];
    expect(u).toMatchObject({ read: false, readFromMs: null, week: [], pace: { reliable: false, lastReadMs: null } });
  });
  test("a history nobody used: read, and empty", () => {
    const u = count(quotaUseDb(), history([[TODAY, { a: 5 }], [TODAY + H, { a: 5 }]]))[7];
    expect(u).toMatchObject({ read: true, total: 0 });
    expect(u.views.project).toEqual([]);
  });
});

describe("closed days", () => {
  test("counted once: a second run reads only today, and says the same", () => {
    const { db, file } = world();
    const store = dayStoreAt(join(scratch, "days"));
    const first = count(db, file, { store });
    expect(readdirSync(join(scratch, "days")).length).toBe(29);
    db.run("DELETE FROM messages WHERE timestamp < ?", [new Date(TODAY).toISOString()]);
    expect(count(db, file, { store })).toEqual(first);
    store.clear();
    expect(readdirSync(join(scratch, "days"))).toEqual([]);
  });
  test("after an install the older days are said to be pending, never counted as nothing", () => {
    const { db, file } = world();
    const store = dayStoreAt(join(scratch, "slow"));
    const first = count(db, file, { store, firstDays: 7 });
    expect([first[1].pendingDays, first[7].pendingDays, first[30].pendingDays]).toEqual([0, 0, 22]);
    expect(first[30].total).toBe(29);
    sameTotals(first);
    // The next run takes every other day at once.
    expect(count(db, file, { store, firstDays: 7 })).toEqual(count(db, file));
  });
  test("yesterday stays open for an hour after midnight", () => {
    const { db, file } = world();
    const store = dayStoreAt(join(scratch, "open"));
    count(db, file, { store, now: TODAY + 30 * 60_000 });
    expect(readdirSync(join(scratch, "open"))).not.toContain(`${TODAY - D}.json`);
  });
});

describe("faster than usual", () => {
  /** `n` points at 10:00 of each day; today's second rise at 13:00 is still to come. */
  const days = (n: (back: number) => number, from: number) => {
    const lines: Array<[number, Record<string, number>]> = [[TODAY - from * D, { a: 0 }]];
    let v = 0;
    for (let back = from; back >= 0; back--) {
      if (v > 60) { v = 0; lines.push([TODAY - back * D + 9 * H, { a: 0 }]); }
      lines.push([TODAY - back * D + 10 * H, { a: (v += n(back)) }]);
      if (back > 0) lines.push([TODAY - back * D + 13 * H, { a: (v += 1) }]);
    }
    return history(lines);
  };
  test("each day against the same day of four weeks, today only up to now", () => {
    const u = count(quotaUseDb(), days((back) => (back < 7 ? 6 : 3), 35))[1];
    expect(u.week).toHaveLength(7);
    expect(u.week[0]).toMatchObject({ dayMs: TODAY - 6 * D, used: 7, usual: 4, weeks: 4 });
    expect(u.week[6]).toMatchObject({ dayMs: TODAY, used: 6, usual: 3, weeks: 4 });
    expect(againstUsual(u.week)).toBeCloseTo(48 / 27, 5);
  });
  test("one week of readings is no usual", () => {
    expect(againstUsual(count(quotaUseDb(), days(() => 5, 10))[7].week)).toBeNull();
  });
});

describe("the pace is a promise only when it was read", () => {
  const hourly = (hours: number, last: number) => history(Array.from({ length: hours }, (_, i) => [last - (hours - 1 - i) * H, { a: i }] as [number, Record<string, number>]));
  test("a day read hour by hour", () => {
    expect(count(quotaUseDb(), hourly(30, NOW))[7].pace).toMatchObject({ pointsPerHour: 1, reliable: true, lastReadMs: NOW });
  });
  test("few readings, or old ones: not reliable", () => {
    expect(count(quotaUseDb(), hourly(5, NOW))[7].pace.reliable).toBe(false);
    expect(count(quotaUseDb(), hourly(40, NOW - 2 * H))[7].pace.reliable).toBe(false);
  });
});

test("whole shares add up to the rounded total", () => {
  expect(wholeShares([33.4, 33.3, 33.3], 100)).toEqual([34, 33, 33]);
  expect(wholeShares([0.5, 0.5], 1)).toEqual([1, 0]);
  expect(wholeShares([], 0)).toEqual([]);
});

describe("ready before it is asked", () => {
  const answer = (at: number, pendingDays = 0) => Object.fromEntries(QUOTA_USE_DAYS.map((d) => [d, { at, pendingDays }])) as unknown as QuotaUseBook;
  test("an old count is given at once and replaced behind", async () => {
    const db = quotaUseDb();
    let runs = 0;
    setQuotaUseRunnerForTests(async (_, now) => { runs++; return answer(now); });
    expect((await sharedQuotaUse(db, 1000))[7].at).toBe(1000);
    expect((await sharedQuotaUse(db, 2000))[7].at).toBe(1000);
    expect(runs).toBe(1);
    const late = 1000 + QUOTA_USE_TTL_MS;
    expect((await sharedQuotaUse(db, late))[7].at).toBe(1000);
    await Bun.sleep(0);
    expect((await sharedQuotaUse(db, late))[7].at).toBe(late);
  });
  test("pending days follow without anyone asking", async () => {
    let left = 3;
    setQuotaUseRunnerForTests(async (_, now) => answer(now, --left));
    await sharedQuotaUse(quotaUseDb(), 1000);
    await Bun.sleep(5);
    expect(left).toBe(0);
  });
  test("days that cannot be kept do not make it count for ever", async () => {
    let runs = 0;
    setQuotaUseRunnerForTests(async (_, now) => { runs++; return answer(now, 22); });
    await sharedQuotaUse(quotaUseDb(), 1000);
    await Bun.sleep(20);
    expect(runs).toBe(2);
  });
  test("the first count failing is an error, not an empty page", async () => {
    setQuotaUseRunnerForTests(async () => { throw new Error("no"); });
    expect(sharedQuotaUse(quotaUseDb(), 1000)).rejects.toThrow("no");
  });
});
