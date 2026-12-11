/**
 * The CI quarantine: the rules (enter, release, alarm) and the CLI on a real git tree.
 *
 * @covers QG-CI-QUARANTINE-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { alarms, emptyState, parseState, MAX_AGE_DAYS, MAX_ENTRIES, RELEASE_AFTER_GREENS, type State } from "../shared/ci-quarantine.ts";
import { applyEvents, judgeReds } from "./ci-quarantine-rules.ts";
import { ownerByPattern } from "./ci-quarantine.ts";
import { gitEnv } from "../tests/setup/bun-test-preload";

const REPO = resolve(import.meta.dir, "..");
const ctx = (onMain = true, now = new Date("2026-12-10T10:00:00Z")) => ({ sha: "abc", run: "https://x/runs/1", now, onMain });

describe("judgeReds", () => {
  const red = (file: string, passed: boolean) => ({ file, output: "(fail) x", passed });
  const quarantined = () => applyEvents(emptyState(), [{ id: "a.test.ts", kind: "quarantine", cause: "flaky", log: "" }], ctx());

  test("on a PR a red never enters, even green on a retry: a fixture, config or env red stays red", () => {
    for (const passed of [true, false]) {
      const r = judgeReds([red("a.test.ts", passed)], emptyState(), () => false, new Set(), false);
      expect(r).toEqual({ blocking: ["a.test.ts"], events: [] });
    }
  });

  test("on main a red that turns green on a retry of the same sha enters as flaky", () => {
    const r = judgeReds([red("a.test.ts", true)], emptyState(), null, new Set(), true);
    expect(r.blocking).toEqual([]);
    expect(r.events).toEqual([{ id: "a.test.ts", kind: "quarantine", cause: "flaky", log: "(fail) x" }]);
  });

  test("on main a red on every attempt blocks; unreached by the diff it is only a suspect", () => {
    expect(judgeReds([red("a.test.ts", false)], emptyState(), () => true, new Set(), true)).toEqual({ blocking: ["a.test.ts"], events: [] });
    const r = judgeReds([red("a.test.ts", false)], emptyState(), () => false, new Set(), true);
    expect(r.blocking).toEqual(["a.test.ts"]);
    expect(r.events).toEqual([{ id: "a.test.ts", kind: "suspect", log: "(fail) x" }]);
  });

  test("a test file the diff edits always blocks, quarantined or not", () => {
    expect(judgeReds([red("a.test.ts", true)], emptyState(), () => false, new Set(["a.test.ts"]), true).blocking).toEqual(["a.test.ts"]);
    expect(judgeReds([red("a.test.ts", true)], quarantined(), () => false, new Set(["a.test.ts"]), false).blocking).toEqual(["a.test.ts"]);
  });

  test("a quarantined red on a PR: green once is spared, red 3 out of 3 blocks", () => {
    expect(judgeReds([red("a.test.ts", true)], quarantined(), () => true, new Set(), false).blocking).toEqual([]);
    expect(judgeReds([red("a.test.ts", false)], quarantined(), () => true, new Set(), false).blocking).toEqual(["a.test.ts"]);
  });
});

describe("applyEvents", () => {
  const entered = (): State => applyEvents(emptyState(), [{ id: "a", kind: "quarantine", cause: "flaky", log: "L" }], ctx());

  test("a PR run never writes the state", () => {
    expect(applyEvents(emptyState(), [{ id: "a", kind: "quarantine", cause: "flaky", log: "L" }], ctx(false))).toEqual(emptyState());
    const s = entered();
    expect(applyEvents(s, [{ id: "a", kind: "pass" }], ctx(false))).toBe(s);
  });

  test(`leaves after ${RELEASE_AFTER_GREENS} green runs of main in a row`, () => {
    expect(RELEASE_AFTER_GREENS).toBe(5);
    let s = entered();
    for (let i = 0; i < RELEASE_AFTER_GREENS - 1; i++) s = applyEvents(s, [{ id: "a", kind: "pass" }], ctx());
    expect(s.entries[0]?.greens).toBe(RELEASE_AFTER_GREENS - 1);
    s = applyEvents(s, [{ id: "a", kind: "pass" }], ctx());
    expect(s.entries).toEqual([]);
    expect(s.released[0]).toMatchObject({ id: "a", greens: RELEASE_AFTER_GREENS });
  });

  test("a red resets the count", () => {
    let s = applyEvents(entered(), [{ id: "a", kind: "pass" }], ctx());
    s = applyEvents(s, [{ id: "a", kind: "fail", log: "again" }], ctx());
    expect(s.entries[0]).toMatchObject({ greens: 0, log: "again" });
  });

  test("a main suspect enters only when it flips: red, green on a later sha, red again", () => {
    let s = applyEvents(emptyState(), [{ id: "h", kind: "suspect", log: "1" }], ctx());
    s = applyEvents(s, [{ id: "h", kind: "suspect", log: "2" }], ctx());
    expect(s.entries).toEqual([]);
    s = applyEvents(s, [{ id: "h", kind: "pass" }], ctx());
    s = applyEvents(s, [{ id: "h", kind: "suspect", log: "3" }], ctx());
    expect(s.entries.map((e) => [e.id, e.cause])).toEqual([["h", "intermittent"]]);
    expect(s.suspects).toEqual([]);
  });

  test("a new entry has an owner", () => {
    const s = applyEvents(emptyState(), [{ id: "a", kind: "quarantine", cause: "flaky", log: "" }], { ...ctx(), ownerOf: () => "Ada <ada@x>" });
    expect(s.entries[0]?.owner).toBe("Ada <ada@x>");
  });

  test("events about ids not quarantined change nothing", () => {
    expect(applyEvents(emptyState(), [{ id: "b", kind: "pass" }, { id: "b", kind: "fail", log: "" }], ctx())).toEqual(emptyState());
  });
});

describe("ownerByPattern", () => {
  test("the last matching pattern wins", () => {
    const co = "* @team\n/scripts/ @ci\n*.test.ts @qa\n";
    expect(ownerByPattern("server/a.ts", co)).toBe("@team");
    expect(ownerByPattern("scripts/x.ts", co)).toBe("@ci");
    expect(ownerByPattern("scripts/x.test.ts", co)).toBe("@qa");
    expect(ownerByPattern("a.ts", "")).toBeNull();
  });
});

describe("alarms (the cap)", () => {
  test(`more than ${MAX_ENTRIES} entries, or one older than ${MAX_AGE_DAYS} days, raise an alarm`, () => {
    const many = applyEvents(emptyState(), Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ id: `t${i}`, kind: "quarantine" as const, cause: "flaky" as const, log: "" })), ctx());
    expect(alarms(many, ctx().now)).toHaveLength(1);
    const old = applyEvents(emptyState(), [{ id: "a", kind: "quarantine", cause: "flaky", log: "" }], ctx(true, new Date("2026-11-01T00:00:00Z")));
    expect(alarms(old, ctx().now)[0]).toContain("a è in quarantena da");
    expect(alarms(entered(), ctx().now)).toEqual([]);
    function entered() { return applyEvents(emptyState(), [{ id: "a", kind: "quarantine", cause: "flaky", log: "" }], ctx()); }
  });

  test("the cap makes the main gate red: `alarms` exits 1 past the cap, 0 within it", () => {
    const dir = mkdtempSync(join(tmpdir(), "quarantine-cap-"));
    const at = (n: number) => { const f = join(dir, `q${n}.json`); writeFileSync(f, JSON.stringify(applyEvents(emptyState(), Array.from({ length: n }, (_, i) => ({ id: `t${i}`, kind: "quarantine" as const, cause: "flaky" as const, log: "" })), ctx(true, new Date())))); return f; };
    const cli = (f: string) => Bun.spawnSync(["bun", "run", "scripts/ci-quarantine.ts", "alarms", "--state", f], { cwd: REPO }).exitCode;
    expect(cli(at(MAX_ENTRIES))).toBe(0);
    expect(cli(at(MAX_ENTRIES + 1))).toBe(1);
  }, 60_000);

  test("an unreadable state is the strict gate: nothing quarantined", () => {
    expect(parseState("{not json")).toEqual(emptyState());
    expect(parseState(null)).toEqual(emptyState());
  });
});

/**
 * THE BAR, end to end through the real runner: a test file that fails once in two (the shape of
 * last night's reds), the PR passes, the file enters quarantine, leaves after the greens; without
 * the quarantine the same run is red (the mutation).
 */
describe("the runner on a test that fails once in two", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarantine-bar-"));
  const counter = join(dir, "runs");
  const flaky = join(dir, "flaky.test.ts");
  writeFileSync(flaky, [
    `import { test, expect } from "bun:test";`,
    `import { existsSync, readFileSync, writeFileSync } from "node:fs";`,
    `test("fails on odd runs", () => {`,
    `  const n = existsSync(${JSON.stringify(counter)}) ? Number(readFileSync(${JSON.stringify(counter)}, "utf8")) : 0;`,
    `  writeFileSync(${JSON.stringify(counter)}, String(n + 1));`,
    `  expect(n % 2).toBe(1);`,
    `});`,
  ].join("\n"));
  const run = (env: Record<string, string>) => {
    writeFileSync(counter, "0");
    const p = Bun.spawnSync(["bun", "run", "scripts/test-unit-shards.ts", flaky], {
      cwd: REPO,
      env: { ...process.env, TOPICS_UNIT_SHARDS: "1", TOPICS_UNIT_SHARD_INDEX: "", TOPICS_UNIT_SHARD_TOTAL: "", TOPICS_QUARANTINE_FILE: "", TOPICS_QUARANTINE_EVENTS_OUT: "", TOPICS_QUARANTINE_BASE: "", TOPICS_QUARANTINE_MAIN: "", CI: "", ...env },
    });
    return { code: p.exitCode, err: p.stderr.toString() };
  };

  const state = join(dir, "quarantine.json");
  const events = join(dir, "events", "unit.json");
  const update = (main = true) => Bun.spawnSync(["bun", "run", "scripts/ci-quarantine.ts", "update", "--state", state, "--events", join(dir, "events"), "--sha", "s", ...(main ? ["--main"] : [])], { cwd: REPO });
  const fixture = join(dir, "fixture.json");
  const broken = join(dir, "broken.test.ts");
  writeFileSync(broken, [
    `import { test, expect } from "bun:test";`,
    `import { readFileSync } from "node:fs";`,
    `test("reads its fixture", () => { expect(JSON.parse(readFileSync(${JSON.stringify(fixture)}, "utf8")).ok).toBe(true); });`,
  ].join("\n"));

  test("on a PR the flaky red is red and the quarantine does not open", () => {
    writeFileSync(state, JSON.stringify(emptyState()));
    const r = run({ TOPICS_QUARANTINE_FILE: state, TOPICS_QUARANTINE_EVENTS_OUT: events });
    expect(r.code).not.toBe(0);
    expect(update(false).exitCode).toBe(0);
    expect(parseState(readFileSync(state, "utf8")).entries).toEqual([]);
  }, 60_000);

  test("on main: green, quarantined, released after the greens", () => {
    writeFileSync(state, JSON.stringify(emptyState()));
    const r = run({ TOPICS_QUARANTINE_FILE: state, TOPICS_QUARANTINE_EVENTS_OUT: events, TOPICS_QUARANTINE_MAIN: "1" });
    expect(r.err).toContain("In quarantena, non blocca");
    expect(r.code).toBe(0);
    expect(update().exitCode).toBe(0);
    expect(parseState(readFileSync(state, "utf8")).entries.map((e) => [e.id, e.cause])).toEqual([[flaky, "flaky"]]);
    // Then main stays green on it (push runs and the daily run): each green is one more step out.
    for (let i = 0; i < RELEASE_AFTER_GREENS; i++) {
      writeFileSync(events, JSON.stringify([{ id: flaky, kind: "pass" }]));
      update();
    }
    const after = parseState(readFileSync(state, "utf8"));
    expect(after.entries).toEqual([]);
    expect(after.released[0]?.id).toBe(flaky);
  }, 60_000);

  test("a PR that breaks a quarantined test through its fixture stays red (3 out of 3)", () => {
    const q = applyEvents(emptyState(), [{ id: broken, kind: "quarantine", cause: "flaky", log: "" }], ctx());
    writeFileSync(state, JSON.stringify(q));
    writeFileSync(fixture, JSON.stringify({ ok: false }));
    const env = { TOPICS_UNIT_SHARDS: "1", TOPICS_UNIT_SHARD_INDEX: "", TOPICS_UNIT_SHARD_TOTAL: "", TOPICS_QUARANTINE_FILE: state, TOPICS_QUARANTINE_EVENTS_OUT: "", TOPICS_QUARANTINE_BASE: "", TOPICS_QUARANTINE_MAIN: "", CI: "" };
    const p = () => Bun.spawnSync(["bun", "run", "scripts/test-unit-shards.ts", broken], { cwd: REPO, env: { ...process.env, ...env } });
    expect(p().exitCode).not.toBe(0);
    writeFileSync(fixture, JSON.stringify({ ok: true }));
    expect(p().exitCode).toBe(0);
  }, 60_000);

  test("mutation: without the quarantine the same main run is red", () => {
    const r = run({ TOPICS_QUARANTINE_FILE: "", TOPICS_QUARANTINE_MAIN: "1" });
    expect(r.code).not.toBe(0);
    expect(existsSync(counter)).toBe(true);
  }, 60_000);
});

describe("the board's cards (server/services/main-ci-watch.ts)", () => {
  test("one card per entry, with the log and the deadline; one alarm card while the cap is crossed", async () => {
    const { quarantineCards } = await import("../server/services/main-ci-watch.ts");
    const state = applyEvents(emptyState(), [{ id: "tests/unit/home.test.ts", kind: "quarantine", cause: "intermittent", log: "HOME=/srv/rh-1 not writable" }], ctx());
    const cards = quarantineCards("p", JSON.stringify(state), ctx().now);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.key).toBe(`ci-quarantine:p:tests/unit/home.test.ts:${state.entries[0]!.since}`);
    expect(cards[0]!.title).toContain("entro il 2026-12-24");
    expect(cards[0]!.description).toContain("HOME=/srv/rh-1 not writable");
    const many = applyEvents(emptyState(), Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ id: `t${i}`, kind: "quarantine" as const, cause: "flaky" as const, log: "" })), ctx());
    expect(quarantineCards("p", JSON.stringify(many), ctx().now).filter((c) => c.key.startsWith("ci-quarantine-alarm:"))).toHaveLength(1);
    expect(quarantineCards("p", null)).toEqual([]);
  }, 120_000); // runs the unit runner several times: past the 30s default on a busy runner
});

/** A non-test gate (a new advisory last night): its red always stands; on main an unreached red is a suspect. */
describe("gate", () => {
  const repo = mkdtempSync(join(tmpdir(), "quarantine-gate-"));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, env: gitEnv() });
  git("init", "-q");
  writeFileSync(join(repo, "package.json"), "{}");
  git("add", "."); git("commit", "-qm", "a");
  const gate = (events: string, main: boolean) => Bun.spawnSync(["bun", "run", join(REPO, "scripts/ci-quarantine.ts"), "gate", "deps", ...(main ? ["--main"] : []), "--base", "HEAD^1", "--reached", "(^|/)package\\.json$", "--", "sh", "-c", "echo new advisory; exit 1"], { cwd: repo, env: gitEnv({ TOPICS_QUARANTINE_EVENTS_OUT: events }) });

  test("red on a PR with nothing recorded; red on main with a suspect when the diff is elsewhere", () => {
    writeFileSync(join(repo, "ui.css"), "a{}");
    git("add", "."); git("commit", "-qm", "ui");
    const pr = join(repo, "out", "pr.json");
    expect(gate(pr, false).exitCode).toBe(1);
    expect(existsSync(pr)).toBe(false);
    const ev = join(repo, "out", "e.json");
    expect(gate(ev, true).exitCode).toBe(1);
    expect(JSON.parse(readFileSync(ev, "utf8"))[0]).toMatchObject({ id: "gate:deps", kind: "suspect" });
  });
});
