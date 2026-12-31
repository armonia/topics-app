/**
 * @covers KEEPAWAKE-04
 * @covers KEEPAWAKE-05
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { freshDb } from "./tasks-test-db";
import { createKeepAwake } from "./keep-awake";
import { resolvePreJobAwakeMinutes, resolveScheduleWakeEnabled, type AppSettings } from "./app-settings";
import {
  createWakeScheduler, currentWakeStatus, MAX_PRE_JOB_AWAKE_MINUTES, nextDueInstant, normalizePreJobAwakeMinutes,
  pmsetDate, pmsetWakeCommand, shouldHoldForJob, wakeInstantFor,
} from "./power-schedule";

const MIGRATIONS = join(import.meta.dir, "../../runtime/db/migrations");
const SCHEDULE_MIGRATIONS = ["20261014225051-scheduled-cards.sql", "20261121105631-scheduled-jobs.sql", "20261126180000-scheduled-delivery-guards.sql", "20261128222054-scheduled-jobs-next-run-zone.sql", "20261129120000-scheduled-jobs-shadow.sql", "20261224000304-scheduled-job-unsigned-start.sql", "20261224163314-scheduled-job-switched-off-by.sql", "20261228130000-automation-workflows.sql"];

let db: Database;
const NOW = new Date("2026-12-06T02:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

function addJob(id: string, nextRunAt: Date | null, extra: { enabled?: number; shadow?: number; deleted?: boolean; action?: string } = {}) {
  db.prepare(`INSERT INTO scheduled_jobs (id, name, schedule_json, action_json, enabled, next_run_at, created_at, updated_at, deleted_at, shadow)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, id, JSON.stringify({ kind: "every", minutes: 60 }), extra.action ?? JSON.stringify({ kind: "command", argv: ["true"] }),
    extra.enabled ?? 1, nextRunAt ? nextRunAt.toISOString() : null, NOW.toISOString(), NOW.toISOString(),
    extra.deleted ? NOW.toISOString() : null, extra.shadow ?? 0);
}

function fakeHelper() {
  const starts: string[] = [];
  return {
    starts,
    start: (c: { cmd: string }) => {
      starts.push(c.cmd);
      const h = { kill: () => true, on: () => h, once: () => h };
      return h as never;
    },
  };
}

beforeEach(() => {
  db = freshDb();
  for (const file of SCHEDULE_MIGRATIONS) db.run(readFileSync(join(MIGRATIONS, file), "utf8"));
});

describe("next due instant", () => {
  test("the earliest future run of a live job, cards included; disabled, deleted, shadow and past ones do not count", () => {
    addJob("past", at(-5));
    addJob("off", at(1), { enabled: 0 });
    addJob("gone", at(1), { deleted: true });
    addJob("trial", at(1), { shadow: 1 });
    addJob("later", at(30));
    addJob("card", at(10), { action: JSON.stringify({ kind: "card", text: "x", status: "todo", labels: [] }) });
    expect(nextDueInstant(db, NOW)?.toISOString()).toBe(at(10).toISOString());
  });

  test("no job: null", () => {
    expect(nextDueInstant(db, NOW)).toBeNull();
  });
});

describe("hold before a job", () => {
  test("held only inside (now, now + lead]", () => {
    expect(shouldHoldForJob(at(3), NOW, 3)).toBe(true);
    expect(shouldHoldForJob(at(1), NOW, 3)).toBe(true);
    expect(shouldHoldForJob(at(4), NOW, 3)).toBe(false);
    // An overdue job that never starts cannot keep the machine awake.
    expect(shouldHoldForJob(at(-1), NOW, 3)).toBe(false);
    expect(shouldHoldForJob(null, NOW, 3)).toBe(false);
  });

  test("lead 0 (the default) never holds, and the lead is clamped", () => {
    expect(shouldHoldForJob(at(1), NOW, 0)).toBe(false);
    expect(normalizePreJobAwakeMinutes(null)).toBe(0);
    expect(normalizePreJobAwakeMinutes(-4)).toBe(0);
    expect(normalizePreJobAwakeMinutes(10_000)).toBe(MAX_PRE_JOB_AWAKE_MINUTES);
    expect(shouldHoldForJob(at(MAX_PRE_JOB_AWAKE_MINUTES + 1), NOW, 10_000)).toBe(false);
  });

  test("keep-awake acquires before a due job with no turn in flight, and releases once it is past", async () => {
    addJob("nightly", at(2));
    const f = fakeHelper();
    let now = NOW;
    const k = createKeepAwake({
      enabled: () => true,
      working: async () => false,
      dueSoon: () => shouldHoldForJob(nextDueInstant(db, now), now, 3),
      platform: "darwin", serverPid: 7, start: f.start,
    });
    await k.tick();
    expect(k.held()).toBe(true);
    expect(f.starts).toEqual(["caffeinate"]);
    now = at(3);
    await k.tick();
    expect(k.held()).toBe(false);
  });

  test("the boot wires the lead time and the wake scheduler into the keep-awake timer", () => {
    const src = readFileSync(join(import.meta.dir, "../boot/timers-shutdown.ts"), "utf8");
    expect(src).toMatch(/dueSoon: \(\) => \{[\s\S]*shouldHoldForJob\(nextDueInstant\(ctx\.db, now\), now, lead\)/);
    expect(src).toMatch(/void keepAwake\.tick\(\); void wakeScheduler\?\.tick\(\);/);
  });

  test("quiet mode keeps the pmset wake off: a copy of the DB never touches the power schedule", () => {
    const src = readFileSync(join(import.meta.dir, "../boot/timers-shutdown.ts"), "utf8");
    expect(src).toMatch(/const wakeScheduler = quietSkip\("[^"]+"\) \? null : createWakeScheduler\(/);
  });
});

describe("settings defaults change nothing", () => {
  test("never touched: no lead time, no scheduled wake", () => {
    const untouched = { preJobAwakeMinutes: null, scheduleWakeEnabled: null } as unknown as AppSettings;
    expect(resolvePreJobAwakeMinutes(untouched)).toBe(0);
    expect(resolveScheduleWakeEnabled(untouched)).toBe(false);
    const set = { preJobAwakeMinutes: 3, scheduleWakeEnabled: true } as unknown as AppSettings;
    expect(resolvePreJobAwakeMinutes(set)).toBe(3);
    expect(resolveScheduleWakeEnabled(set)).toBe(true);
  });
});

describe("scheduled wake", () => {
  test("a job inside the awake window needs no wake; a later one gets a wake two minutes before", () => {
    expect(wakeInstantFor(at(1), NOW, 0)).toBeNull();
    expect(wakeInstantFor(at(5), NOW, 10)).toBeNull();
    expect(wakeInstantFor(at(60), NOW, 0)?.toISOString()).toBe(at(58).toISOString());
    expect(wakeInstantFor(null, NOW, 0)).toBeNull();
  });

  test("pmset runs through sudo -n with its local date format", () => {
    const d = new Date(2026, 11, 7, 3, 4, 5);
    expect(pmsetDate(d)).toBe("12/07/26 03:04:05");
    expect(pmsetWakeCommand(d)).toEqual({ cmd: "sudo", args: ["-n", "pmset", "schedule", "wake", "12/07/26 03:04:05"] });
    expect(pmsetWakeCommand(d, true).args).toEqual(["-n", "pmset", "schedule", "cancel", "wake", "12/07/26 03:04:05"]);
  });

  test("schedules once per target, moves the wake when the job moves", async () => {
    const calls: string[][] = [];
    let due: Date = at(120);
    const w = createWakeScheduler({
      enabled: () => true, leadMinutes: () => 0, nextDue: () => due, now: () => NOW, platform: "darwin",
      run: async (_cmd, args) => { calls.push(args); return { ok: true, output: "" }; },
    });
    await w.tick();
    await w.tick();
    expect(calls.length).toBe(1);
    expect(currentWakeStatus()).toEqual({ enabled: true, scheduledFor: at(118).toISOString(), blockedReason: null });
    due = at(240);
    await w.tick();
    expect(calls.map((c) => c.slice(2, 4))).toEqual([["schedule", "wake"], ["schedule", "cancel"], ["schedule", "wake"]]);
  });

  test("sudo refused: logged once, reason exposed, never retried until switched off and on", async () => {
    const logs: string[] = [];
    let calls = 0;
    let on = true;
    const w = createWakeScheduler({
      enabled: () => on, leadMinutes: () => 0, nextDue: () => at(120), now: () => NOW, platform: "darwin",
      run: async () => { calls++; return { ok: false, output: "sudo: a password is required" }; },
      log: (l) => logs.push(l),
    });
    await w.tick();
    await w.tick();
    expect(calls).toBe(1);
    expect(logs.length).toBe(1);
    expect(currentWakeStatus().blockedReason).toContain("a password is required");
    on = false;
    await w.tick();
    expect(currentWakeStatus()).toEqual({ enabled: false, scheduledFor: null, blockedReason: null });
    on = true;
    await w.tick();
    expect(calls).toBe(2);
  });

  test("off by default path and non-macOS never run a command", async () => {
    let calls = 0;
    const run = async () => { calls++; return { ok: true, output: "" }; };
    await createWakeScheduler({ enabled: () => false, leadMinutes: () => 0, nextDue: () => at(120), now: () => NOW, platform: "darwin", run }).tick();
    await createWakeScheduler({ enabled: () => true, leadMinutes: () => 0, nextDue: () => at(120), now: () => NOW, platform: "linux", run }).tick();
    expect(calls).toBe(0);
    expect(currentWakeStatus().blockedReason).toContain("macOS only");
  });
});
