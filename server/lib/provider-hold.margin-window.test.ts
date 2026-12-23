/**
 * THE CLIENT MARGIN READS A WINDOW WITH AN END (18/12): the dispatcher held ~40
 * cards at "five-hour window at 73%, resumes at 13:10", then 74% → 13:12, then
 * 75% → 13:15: the reset was always "now plus five hours", so the margin never
 * ended, and its value matched no account (the hub gave the two free accounts
 * 40% and 45%). The margin must read the window of the account that will handle
 * the card, with its real reset, and a person must be able to lift it.
 *
 * @covers HOLD-33
 * @covers HUBBR-20
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeEarlyStop, clearPlanUsage, clearProviderHold, dispatchBrakes, resetClaudeEarlyStopLift,
} from "./provider-hold";
import { setActiveQuotaAccount } from "../usage/active-quota-account";
import { PLAN_CLIENT_MARGIN_AT } from "../../shared/provider-hold";
import { createTasksRouter } from "../routes/tasks";
import { call, freshDb, makeCtx } from "../routes/tasks-test-support";

const MIN = 60_000;
const HOUR = 60 * MIN;
const sec = (ms: number) => Math.floor(ms / 1000);

let dir = "";
let file = "";
const prevDir = process.env.TOPICS_USAGE_HISTORY_DIR;
const prevBaseUrl = process.env.ANTHROPIC_BASE_URL;
/** Puts the rotation in front of the API (a loopback base URL) or not, the way production reads it. */
function rotation(on: boolean): void {
  process.env.ANTHROPIC_BASE_URL = on ? "http://127.0.0.1:8787" : "https://api.anthropic.com";
  clearPlanUsage();
}

beforeEach(() => {
  clearPlanUsage(); clearProviderHold(); resetClaudeEarlyStopLift();
  dir = mkdtempSync(join(tmpdir(), "margin-window-"));
  file = join(dir, "history.jsonl");
  process.env.TOPICS_USAGE_HISTORY_DIR = dir;
  rotation(false);
  setActiveQuotaAccount("claude3");
});
afterEach(() => {
  clearPlanUsage(); clearProviderHold(); resetClaudeEarlyStopLift();
  if (prevBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prevBaseUrl;
  setActiveQuotaAccount(null);
  if (prevDir === undefined) delete process.env.TOPICS_USAGE_HISTORY_DIR; else process.env.TOPICS_USAGE_HISTORY_DIR = prevDir;
  rmSync(dir, { recursive: true, force: true });
});

/** One sampler line: `s` is account → 5h %, `r` (optional) account → reset ms. */
function sample(atMs: number, s: Record<string, number>, r?: Record<string, number>): void {
  const line = {
    t: sec(atMs),
    s: Object.fromEntries(Object.entries(s).map(([a, v]) => [`claude|${a}|5h`, v])),
    ...(r ? { r: Object.fromEntries(Object.entries(r).map(([a, v]) => [`claude|${a}|5h`, sec(v)])) } : {}),
  };
  appendFileSync(file, `${JSON.stringify(line)}\n`);
}

const margin = (nowMs: number) => claudeEarlyStop(nowMs, PLAN_CLIENT_MARGIN_AT);

describe("the client margin ends at the account's real reset", () => {
  const T0 = Date.UTC(2026, 11, 18, 7, 10, 35);

  test("a resets_at that stays put: the margin ends at that hour", () => {
    const reset = T0 + 2 * HOUR;
    sample(T0, { claude3: 73 }, { claude3: reset });
    expect(margin(T0)).toEqual({ utilization: 73, resetsAtMs: reset });
    sample(T0 + 5 * MIN, { claude3: 75 }, { claude3: reset });
    expect(margin(T0 + 5 * MIN)).toEqual({ utilization: 75, resetsAtMs: reset });
    // Still read a minute before the reset: same end. At the reset: gone.
    sample(reset - 10 * MIN, { claude3: 78 }, { claude3: reset });
    expect(margin(reset - MIN)?.resetsAtMs).toBe(reset);
    expect(margin(reset)).toBeNull();
  });

  test("readings that move the reset (now + 5 h) do not stretch the margin past the real reset", () => {
    const reset = T0 + 2 * HOUR;
    // The one reading that knows the reset, then a writer that does not: every
    // later line would say "now plus five hours" (13:10, 13:12, 13:15 local).
    sample(T0, { claude3: 73 }, { claude3: reset });
    sample(T0 + 2 * MIN + 20_000, { claude3: 74 });
    sample(T0 + 5 * MIN + 16_000, { claude3: 75 });
    expect(margin(T0 + 6 * MIN)).toEqual({ utilization: 75, resetsAtMs: reset });
    sample(reset - 5 * MIN, { claude3: 77 });
    expect(margin(reset - MIN)?.resetsAtMs).toBe(reset);
    expect(margin(reset)).toBeNull();
    expect(dispatchBrakes(reset)).toEqual([]);
  });

  test("with no reset ever recorded the end is fixed at the window's first reading plus five hours", () => {
    sample(T0, { claude3: 73 });
    const first = margin(T0)!.resetsAtMs;
    expect(first).toBe(sec(T0) * 1000 + 5 * HOUR);
    sample(T0 + 2 * MIN, { claude3: 74 });
    sample(T0 + 5 * MIN, { claude3: 75 });
    expect(margin(T0 + 5 * MIN)!.resetsAtMs).toBe(first);
  });

  test("behind the rotation the margin reads the account that will serve the card", () => {
    rotation(true);
    setActiveQuotaAccount("person");
    sample(T0, { claude1: 100, claude2: 100, claude3: 40, claude4: 45, claude5: 100, claude6: 100, person: 75 }, { claude3: T0 + HOUR, claude4: T0 + 2 * HOUR });
    expect(margin(T0)).toBeNull();
    expect(dispatchBrakes(T0)).toEqual([]);
    // Without the rotation the login in use is the one that serves: its 75% holds.
    rotation(false);
    expect(margin(T0)?.utilization).toBe(75);
  });
});

describe("POST /api/dispatch/brakes/lift lifts the 70% margin for the window in force", () => {
  const T0 = Date.now();

  test("lifted at 75%, and it holds across later readings of the same window", async () => {
    const reset = T0 + 2 * HOUR;
    writeFileSync(file, "");
    sample(T0 - MIN, { claude3: 75 });
    expect(margin(T0)?.utilization).toBe(75);
    expect(dispatchBrakes(T0)).toEqual([{ provider: "claude", window: "five_hour", utilization: 75, untilMs: margin(T0)!.resetsAtMs, liftable: true }]);

    const router = createTasksRouter(makeCtx(freshDb(), []));
    const res = await call(router, "POST", "/api/dispatch/brakes/lift");
    expect(res?.status).toBe(200);
    expect(margin(Date.now())).toBeNull();

    // Later readings of the same window, one with the real reset recorded: still lifted.
    sample(T0, { claude3: 76 });
    expect(margin(T0 + 30_000)).toBeNull();
    sample(T0 + 30_000, { claude3: 78 }, { claude3: reset });
    expect(margin(T0 + MIN)).toBeNull();
    expect(dispatchBrakes(T0 + MIN)).toEqual([]);
  });

  test("below the margin there is nothing to lift", async () => {
    sample(T0 - MIN, { claude3: 50 });
    const router = createTasksRouter(makeCtx(freshDb(), []));
    const res = await call(router, "POST", "/api/dispatch/brakes/lift");
    expect(res?.status).toBe(409);
  });
});
