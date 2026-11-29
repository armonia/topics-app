/**
 * The provider hold: one memo for every clock that would otherwise find out on
 * its own that the plan's window is spent.
 *
 * @covers RESUME-04
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerHold, isProviderHeld, setProviderHold, clearProviderHold, onProviderHold, holdUntilLabel, holdAsksAPerson, HOLD_ASKS_A_PERSON_MS, configureProviderHoldStore, resetProviderHoldStore, planUsage, recordPlanUsage, onPlanUsage, clearPlanUsage, holdForApiDown, liftApiDownHold, API_DOWN_HOLD_MS, holdFromDeclaredReset } from "./provider-hold";
import { restoreTimeZone, systemClock } from "../../tests/helpers/system-clock";
import { PLAN_DISPATCH_HOLD_AT, PLAN_USAGE_WARN_AT, readDeclaredReset } from "../../shared/provider-hold";

const NOW = 1_800_000_000_000;

describe("the hold survives a restart (mirrored on disk)", () => {
  let dir = "";
  beforeEach(() => { clearProviderHold(); dir = mkdtempSync(join(tmpdir(), "provider-hold-")); });
  afterEach(() => { clearProviderHold(); resetProviderHoldStore(); rmSync(dir, { recursive: true, force: true }); });

  test("set writes the memo, clear removes it", () => {
    const path = join(dir, "state", "provider-hold.json");
    expect(configureProviderHoldStore(path, NOW)).toBeNull();
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "finestra di 5 ore esaurita" }, NOW);
    expect(JSON.parse(readFileSync(path, "utf8")).claude.untilMs).toBe(NOW + 60_000);
    clearProviderHold();
    expect(existsSync(path)).toBe(false);
  });

  test("the next process adopts a hold that has not ended, and tells its listeners", () => {
    const path = join(dir, "provider-hold.json");
    writeFileSync(path, JSON.stringify({ untilMs: NOW + 3_600_000, window: "seven_day", reason: "finestra settimanale esaurita", sinceMs: NOW - 1000 }));
    const seen: (number | null)[] = [];
    onProviderHold((h) => seen.push(h?.untilMs ?? null));
    const restored = configureProviderHoldStore(path, NOW);
    expect(restored?.reason).toBe("finestra settimanale esaurita");
    expect(providerHold(NOW)?.window).toBe("seven_day");
    expect(seen).toEqual([NOW + 3_600_000]);
  });

  test("an expired or unreadable memo is removed, not adopted", () => {
    const expired = join(dir, "expired.json");
    writeFileSync(expired, JSON.stringify({ untilMs: NOW - 1, window: "five_hour", reason: "ieri" }));
    expect(configureProviderHoldStore(expired, NOW)).toBeNull();
    expect(existsSync(expired)).toBe(false);
    const garbage = join(dir, "garbage.json");
    writeFileSync(garbage, "{not json");
    expect(configureProviderHoldStore(garbage, NOW)).toBeNull();
    expect(existsSync(garbage)).toBe(false);
    expect(providerHold(NOW)).toBeNull();
  });
});

describe("provider hold", () => {
  beforeEach(() => { clearProviderHold(); resetProviderHoldStore(); });

  test("a hold is in force until its end, then forgotten by itself", () => {
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "finestra di 5 ore del piano esaurita" }, NOW);
    expect(providerHold(NOW)?.untilMs).toBe(NOW + 60_000);
    expect(providerHold(NOW + 59_999)).not.toBeNull();
    expect(providerHold(NOW + 60_000)).toBeNull();
  });

  test("a later end replaces an earlier one; a shorter one does not shorten it", () => {
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "a" }, NOW);
    setProviderHold({ untilMs: NOW + 120_000, window: "seven_day", reason: "b" }, NOW);
    expect(providerHold(NOW)?.reason).toBe("b");
    setProviderHold({ untilMs: NOW + 30_000, window: "five_hour", reason: "c" }, NOW);
    expect(providerHold(NOW)?.reason).toBe("b");
  });

  test("a successful request lifts it, and the listeners hear both ends", () => {
    const seen: (number | null)[] = [];
    const off = onProviderHold((h) => seen.push(h?.untilMs ?? null));
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "a" }, NOW);
    clearProviderHold();
    clearProviderHold(); // idempotent: no second null
    off();
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "a" }, NOW);
    expect(seen).toEqual([NOW + 60_000, null]);
  });

  test("the label is an hour a person reads", () => {
    expect(holdUntilLabel({ untilMs: NOW }, NOW)).toMatch(/^\d{2}:\d{2}$/);
  });

  /**
   * SIX HOURS AND SIX DAYS READ THE SAME when the label is an hour alone. The
   * live memo on 2026-09-17 ended on 19/09 at 14:45 and the log said "resumes
   * at 14:45" 43 times over three days, each line looking like this afternoon.
   */
  test("a wall that is not today carries its date", () => {
    const sixDays = NOW + 6 * 24 * 3_600_000;
    expect(holdUntilLabel({ untilMs: sixDays }, NOW)).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2}$/);
    // Same hour, today: the date would be noise, and the hour is the answer.
    expect(holdUntilLabel({ untilMs: NOW + 60_000 }, NOW)).toMatch(/^\d{2}:\d{2}$/);
  });

  test("past a day the hold is a question, not a wait", () => {
    expect(holdAsksAPerson({ untilMs: NOW + 5 * 3_600_000 }, NOW)).toBe(false);
    expect(holdAsksAPerson({ untilMs: NOW + HOLD_ASKS_A_PERSON_MS }, NOW)).toBe(false);
    expect(holdAsksAPerson({ untilMs: NOW + HOLD_ASKS_A_PERSON_MS + 1 }, NOW)).toBe(true);
    // The measured one: a Codex wall six days out is a spent plan.
    expect(holdAsksAPerson({ untilMs: NOW + 6 * 24 * 3_600_000 }, NOW)).toBe(true);
  });
});

describe("a hold is per provider", () => {
  beforeEach(() => { clearProviderHold(); clearProviderHold("codex"); resetProviderHoldStore(); });
  afterEach(() => { clearProviderHold(); clearProviderHold("codex"); });

  test("a Codex wall does not touch Claude's, and vice versa", () => {
    setProviderHold({ untilMs: NOW + 60_000, window: "usage_limit", reason: "Codex plan usage limit reached", provider: "codex" }, NOW);
    expect(providerHold(NOW)).toBeNull();
    expect(providerHold(NOW, "codex")?.reason).toBe("Codex plan usage limit reached");
    expect(isProviderHeld("codex", NOW)).toBe(true);
    expect(isProviderHeld("claude-code", NOW)).toBe(false);
    setProviderHold({ untilMs: NOW + 30_000, window: "five_hour", reason: "finestra di 5 ore esaurita" }, NOW);
    expect(isProviderHeld("topics", NOW)).toBe(true);
    expect(providerHold(NOW, "codex")).not.toBeNull();
  });

  test("only the Claude hold reaches the listener", () => {
    const seen: Array<number | null> = [];
    const off = onProviderHold((h) => seen.push(h?.untilMs ?? null));
    setProviderHold({ untilMs: NOW + 60_000, window: "usage_limit", reason: "held", provider: "codex" }, NOW);
    expect(seen).toEqual([]);
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "held" }, NOW);
    off();
    expect(seen).toEqual([NOW + 60_000]);
  });

  test("an unrecognised provider carries no hold key, so it is never reported held", () => {
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "held" }, NOW);
    expect(isProviderHeld("openai", NOW)).toBe(false);
  });
});

/**
 * AN API THAT DOES NOT ANSWER HOLDS THE RESUME TOO (card e30f35e4). The CLI
 * says so on stdout (`system/api_retry`), and the first answer any child gets
 * lifts it. Measured 25/09: a blackout from 02:00 to 03:20Z, and a resend at
 * once would have gone back into it four times.
 *
 * @covers RESUME-04
 */
describe("the API outage hold", () => {
  let dir = "";
  beforeEach(() => { clearProviderHold(); resetProviderHoldStore(); dir = mkdtempSync(join(tmpdir(), "provider-hold-")); });
  afterEach(() => { clearProviderHold(); resetProviderHoldStore(); rmSync(dir, { recursive: true, force: true }); });

  test("a retry opens it for a short horizon, and every retry after pushes the horizon on", () => {
    expect(holdForApiDown(NOW).window).toBe("api-down");
    expect(providerHold(NOW)?.untilMs).toBe(NOW + API_DOWN_HOLD_MS);
    holdForApiDown(NOW + 60_000);
    expect(providerHold(NOW)?.untilMs).toBe(NOW + 60_000 + API_DOWN_HOLD_MS);
    // Nobody retrying any more: it ends by itself, and the sweep probes.
    expect(providerHold(NOW + 60_000 + API_DOWN_HOLD_MS)).toBeNull();
  });

  test("an outage that outlives its hold waits twice as long before the next probe, up to an hour; an answer starts over", () => {
    // Each hold that ran out with the API still down cost a resend that met it,
    // a copy of the message in the chat: a 5xx blackout of three hours made
    // one every quarter of an hour at a fixed ten minutes.
    let t = NOW;
    const horizons: number[] = [];
    for (let i = 0; i < 5; i++) {
      holdForApiDown(t);
      const until = providerHold(t)!.untilMs;
      horizons.push(until - t);
      t = until + 60_000; // ran out; the resend meets a retry a minute later
    }
    expect(horizons).toEqual([1, 2, 4, 6, 6].map((k) => k * API_DOWN_HOLD_MS));
    liftApiDownHold(t);
    holdForApiDown(t + 1);
    expect(providerHold(t + 1)!.untilMs).toBe(t + 1 + API_DOWN_HOLD_MS);
  });

  test("an answer lifts it, and the listeners hear the lift", () => {
    const seen: Array<string | null> = [];
    const off = onProviderHold((h) => seen.push(h?.window ?? null));
    holdForApiDown(NOW);
    liftApiDownHold(NOW);
    off();
    expect(providerHold(NOW)).toBeNull();
    expect(seen).toEqual(["api-down", null]);
  });

  test("a spent plan window is neither replaced nor lifted by it", () => {
    setProviderHold({ untilMs: NOW + 60_000, window: "five_hour", reason: "finestra di 5 ore esaurita" }, NOW);
    expect(holdForApiDown(NOW).window).toBe("five_hour");
    liftApiDownHold(NOW);
    expect(providerHold(NOW)?.window).toBe("five_hour");
  });

  test("a reload in the middle of the outage keeps it", () => {
    // What the process before this one mirrored on disk.
    const path = join(dir, "provider-hold.json");
    writeFileSync(path, JSON.stringify({ claude: { untilMs: NOW + API_DOWN_HOLD_MS, window: "api-down", reason: "l'API di Claude non risponde", sinceMs: NOW } }));
    expect(configureProviderHoldStore(path, NOW)?.window).toBe("api-down");
  });
});

/**
 * HOW FULL the window is, which the hold does not answer.
 *
 * @covers USAGE-21
 */
describe("the plan-usage memo", () => {
  beforeEach(() => { clearPlanUsage(); });
  afterEach(() => { clearPlanUsage(); });

  test("no reading at all is not an empty window", () => {
    expect(planUsage(NOW)).toBeNull();
  });

  test("the newest reading wins, even when it is lower", () => {
    // Unlike the hold there is no longer-wall-wins here: a window that reset
    // genuinely goes back to nearly empty, and a memo that only ever climbed
    // would brake the queue for good.
    recordPlanUsage({ fiveHour: { utilization: 92, resetsAtMs: NOW + 60_000 }, sevenDay: null }, NOW);
    recordPlanUsage({ fiveHour: { utilization: 4, resetsAtMs: NOW + 5 * 3_600_000 }, sevenDay: null }, NOW + 1);
    expect(planUsage(NOW + 1)?.fiveHour?.utilization).toBe(4);
    expect(planUsage(NOW + 1)?.observedAtMs).toBe(NOW + 1);
  });

  test("a window past its own reset drops out, one at a time", () => {
    recordPlanUsage({
      fiveHour: { utilization: 92, resetsAtMs: NOW + 60_000 },
      sevenDay: { utilization: 40, resetsAtMs: NOW + 600_000 },
    }, NOW);
    expect(planUsage(NOW + 60_000)?.fiveHour).toBeNull();
    expect(planUsage(NOW + 60_000)?.sevenDay?.utilization).toBe(40);
    expect(planUsage(NOW + 600_000)).toBeNull();
  });

  test("a reading without a reset instant never expires by itself", () => {
    recordPlanUsage({ fiveHour: { utilization: 55, resetsAtMs: null }, sevenDay: null }, NOW);
    expect(planUsage(NOW + 86_400_000)?.fiveHour?.utilization).toBe(55);
  });

  test("the listeners hear every reading and the clearing", () => {
    const seen: (number | null)[] = [];
    const off = onPlanUsage((u) => seen.push(u?.fiveHour?.utilization ?? null));
    recordPlanUsage({ fiveHour: { utilization: 12, resetsAtMs: NOW + 60_000 }, sevenDay: null }, NOW);
    clearPlanUsage();
    clearPlanUsage(); // idempotent: no second null
    off();
    recordPlanUsage({ fiveHour: { utilization: 12, resetsAtMs: NOW + 60_000 }, sevenDay: null }, NOW);
    expect(seen).toEqual([12, null]);
  });

  test("the two thresholds keep their order, and both sit under exhaustion", () => {
    expect(PLAN_USAGE_WARN_AT).toBeLessThan(PLAN_DISPATCH_HOLD_AT);
    expect(PLAN_DISPATCH_HOLD_AT).toBeLessThan(100);
  });
});

describe("an error that declares its own reset", () => {
  const text = (iso: string) => `API Error: 400 Only the reserve is left: a@b.c (1% left). Every other account is out until 09:00. (resets_at: ${iso})`;

  test("the instant is read from the tail, and only from it", () => {
    expect(readDeclaredReset(text("2026-11-20T08:00:00Z"))).toBe(Date.UTC(2026, 10, 20, 8, 0, 0));
    expect(readDeclaredReset("API Error: 429 rate limited, retry later")).toBeNull();
    expect(readDeclaredReset(text("domani"))).toBeNull();
    expect(readDeclaredReset(undefined)).toBeNull();
  });

  test("a reset still ahead is a wall until then; a past one is none", () => {
    const iso = new Date(NOW + 3_600_000).toISOString();
    expect(holdFromDeclaredReset(text(iso), NOW)).toMatchObject({ untilMs: NOW + 3_600_000, window: "usage_limit" });
    expect(holdFromDeclaredReset(text(iso), NOW + 7_200_000)).toBeNull();
    expect(holdFromDeclaredReset("503 overloaded", NOW)).toBeNull();
  });
});

/**
 * The status line says WHEN a hold ends, and a laptop that crosses a border must
 * not keep saying it in the zone it left. One fixed instant, three zones: each
 * must give its own wall clock.
 */
describe("holdUntilLabel follows the device zone", () => {
  const FIXED = Date.parse("2026-11-28T19:30:00Z");
  let savedTz: string | undefined;
  beforeEach(() => { savedTz = process.env.TZ; });
  afterEach(() => restoreTimeZone(savedTz));

  // Zones with stable rules (CI's Linux ICU can differ on the others); the expected clock is the system's.
  test.each([
    ["Europe/Rome", "20:30"],
    ["America/New_York", "14:30"],
    ["Asia/Kolkata", "01:00"],
  ] as const)("%s: resumes at %s", (zone, clock) => {
    process.env.TZ = zone;
    const label = holdUntilLabel({ untilMs: FIXED }, FIXED - 3_600_000);
    expect(label.slice(-5)).toBe(systemClock(zone, FIXED));
    expect(label.slice(-5)).toBe(clock);
  });

  test("the day it ends is the user's day: late in Rome is still yesterday in New York", () => {
    const until = Date.parse("2026-11-29T04:15:00Z");
    process.env.TZ = "Europe/Rome";
    expect(holdUntilLabel({ untilMs: until }, FIXED)).toBe("29/11 05:15");
    process.env.TZ = "America/New_York";
    expect(holdUntilLabel({ untilMs: until }, FIXED)).toBe("23:15");
  });
});
