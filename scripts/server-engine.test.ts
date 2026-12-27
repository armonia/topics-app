/**
 * The verdict that sends production back to Bun.
 *
 * @covers RUSTSRV-06
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { healthProblem, judge, PROBE_PATHS, type CheckDeps } from "./server-engine";

const state = { pid: 7, port: 1, token: "t" };
const timing = { bootMs: 10_000, stableMs: 5_000, everyMs: 1_000, strikes: 3 };

function world(problems: (string | null)[], over: Partial<CheckDeps> = {}): CheckDeps {
  let clock = 0;
  return {
    state: () => state,
    alive: () => true,
    selected: () => "rust",
    supervised: () => true,
    problem: async () => (problems.length > 1 ? problems.shift()! : problems[0]!),
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    ...over,
  };
}

describe("judge", () => {
  test("healthy through the stable window passes", async () => {
    expect(await judge(7, world([null]), timing)).toEqual({ ok: true, reason: "healthy" });
  });

  test("never healthy fails at the boot deadline, naming what is wrong", async () => {
    const verdict = await judge(7, world(["healthz answered 503"]), timing);
    expect(verdict).toEqual({ ok: false, reason: "not healthy in 10s: healthz answered 503" });
  });

  test("a server that writes no state file fails", async () => {
    expect((await judge(7, world([null], { state: () => null }), timing))?.ok).toBe(false);
  });

  test("a server that ends fails", async () => {
    expect((await judge(7, world([null], { alive: () => false }), timing))?.ok).toBe(false);
  });

  test("a supervisor that is stopping is no verdict", async () => {
    expect(await judge(7, world([null], { alive: () => false, supervised: () => false }), timing)).toBeNull();
  });

  test("three failures in a row after a healthy answer fail", async () => {
    const verdict = await judge(7, world([null, "a", "b", "c"]), timing);
    expect(verdict).toEqual({ ok: false, reason: "stopped answering: c" });
  });

  test("a single slow probe does not fail", async () => {
    expect((await judge(7, world([null, "a", null]), timing))?.ok).toBe(true);
  });

  test("switched off meanwhile: no verdict", async () => {
    expect(await judge(7, world([null], { selected: () => "bun" }), timing)).toBeNull();
  });
});

describe("healthProblem", () => {
  const answers = (health: unknown, routeStatus = 200) => async (_state: unknown, path: string) =>
    path.startsWith("/__daemon/") ? Response.json(health) : new Response("", { status: routeStatus });
  const whole = { db: "ok", bundle: { ok: true } };

  test("healthy", async () => expect(await healthProblem(state, answers(whole))).toBeNull());
  test("unreadable database", async () => expect(await healthProblem(state, answers({ ...whole, db: "failed" }))).toBe("database: failed"));
  test("broken bundle", async () =>
    expect(await healthProblem(state, answers({ db: "ok", bundle: { ok: false, missing: "index.html" } }))).toBe("app bundle: index.html"));
  test("a route the app needs is not served", async () =>
    expect(await healthProblem(state, answers(whole, 501))).toBe(`GET ${PROBE_PATHS[0]} answered 501`));
});

test("the supervisor runs Rust only on the switch, and checks every Rust start", () => {
  const supervisor = readFileSync(join(import.meta.dir, "start-prod.sh"), "utf8");
  expect(supervisor).toContain('[ "$(cat "$ENGINE_HOME/server-engine" 2>/dev/null)" = rust ]');
  expect(supervisor).toContain('server-engine.ts" check --pid "$SERVER_PID"');
});
