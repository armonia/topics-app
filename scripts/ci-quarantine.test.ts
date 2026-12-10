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
import { gitEnv } from "../tests/setup/bun-test-preload";

const REPO = resolve(import.meta.dir, "..");
const ctx = (onMain = true, now = new Date("2026-12-10T10:00:00Z")) => ({ sha: "abc", run: "https://x/runs/1", now, onMain });

describe("judgeReds", () => {
  const red = (file: string, rerunPassed: boolean) => ({ file, output: "(fail) x", rerunPassed });

  test("a red that turns green on the rerun is quarantined, not blocking", () => {
    const r = judgeReds([red("a.test.ts", true)], emptyState(), null, new Set());
    expect(r.blocking).toEqual([]);
    expect(r.events).toEqual([{ id: "a.test.ts", kind: "quarantine", cause: "flaky", log: "(fail) x" }]);
  });

  test("a red twice that the diff reaches blocks", () => {
    expect(judgeReds([red("a.test.ts", false)], emptyState(), () => true, new Set()).blocking).toEqual(["a.test.ts"]);
    expect(judgeReds([red("a.test.ts", false)], emptyState(), null, new Set()).blocking).toEqual(["a.test.ts"]);
  });

  test("a red twice that the diff does not reach is quarantined (the runner's HOME, a stray daemon)", () => {
    const r = judgeReds([red("a.test.ts", false)], emptyState(), () => false, new Set());
    expect(r.blocking).toEqual([]);
    expect(r.events[0]).toMatchObject({ kind: "quarantine", cause: "unreached" });
  });

  test("a test file the diff edits is never quarantined: the red is its author's", () => {
    expect(judgeReds([red("a.test.ts", true)], emptyState(), () => false, new Set(["a.test.ts"])).blocking).toEqual(["a.test.ts"]);
  });

  test("an already quarantined red never blocks and resets its greens", () => {
    const state = applyEvents(emptyState(), [{ id: "a.test.ts", kind: "quarantine", cause: "flaky", log: "" }], ctx());
    const r = judgeReds([red("a.test.ts", false)], state, () => true, new Set());
    expect(r.blocking).toEqual([]);
    expect(r.events).toEqual([{ id: "a.test.ts", kind: "fail", log: "(fail) x" }]);
  });
});

describe("applyEvents", () => {
  const entered = (): State => applyEvents(emptyState(), [{ id: "a", kind: "quarantine", cause: "flaky", log: "L" }], ctx());

  test(`leaves after ${RELEASE_AFTER_GREENS} green runs of main in a row`, () => {
    let s = entered();
    for (let i = 0; i < RELEASE_AFTER_GREENS - 1; i++) s = applyEvents(s, [{ id: "a", kind: "pass" }], ctx());
    expect(s.entries[0]?.greens).toBe(RELEASE_AFTER_GREENS - 1);
    s = applyEvents(s, [{ id: "a", kind: "pass" }], ctx());
    expect(s.entries).toEqual([]);
    expect(s.released[0]).toMatchObject({ id: "a", greens: RELEASE_AFTER_GREENS });
  });

  test("a red resets the count; a pull request green does not count", () => {
    let s = applyEvents(entered(), [{ id: "a", kind: "pass" }], ctx());
    s = applyEvents(s, [{ id: "a", kind: "pass" }], ctx(false));
    expect(s.entries[0]?.greens).toBe(1);
    s = applyEvents(s, [{ id: "a", kind: "fail", log: "again" }], ctx());
    expect(s.entries[0]).toMatchObject({ greens: 0, log: "again" });
  });

  test("events about ids not quarantined change nothing", () => {
    expect(applyEvents(emptyState(), [{ id: "b", kind: "pass" }, { id: "b", kind: "fail", log: "" }], ctx())).toEqual(emptyState());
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
      env: { ...process.env, TOPICS_UNIT_SHARDS: "1", TOPICS_UNIT_SHARD_INDEX: "", TOPICS_UNIT_SHARD_TOTAL: "", TOPICS_QUARANTINE_FILE: "", TOPICS_QUARANTINE_EVENTS_OUT: "", TOPICS_QUARANTINE_BASE: "", CI: "", ...env },
    });
    return { code: p.exitCode, err: p.stderr.toString() };
  };

  test("with the quarantine: green, quarantined, released after the greens", () => {
    const state = join(dir, "quarantine.json");
    const events = join(dir, "events", "unit.json");
    const r = run({ TOPICS_QUARANTINE_FILE: state, TOPICS_QUARANTINE_EVENTS_OUT: events });
    expect(r.err).toContain("In quarantena, non blocca");
    expect(r.code).toBe(0);
    const update = () => Bun.spawnSync(["bun", "run", "scripts/ci-quarantine.ts", "update", "--state", state, "--events", join(dir, "events"), "--sha", "s", "--main"], { cwd: REPO });
    expect(update().exitCode).toBe(0);
    expect(parseState(readFileSync(state, "utf8")).entries.map((e) => [e.id, e.cause])).toEqual([[flaky, "flaky"]]);
    // Then main stays green on it: each green push run is one more step out.
    for (let i = 0; i < RELEASE_AFTER_GREENS; i++) {
      writeFileSync(events, JSON.stringify([{ id: flaky, kind: "pass" }]));
      update();
    }
    const after = parseState(readFileSync(state, "utf8"));
    expect(after.entries).toEqual([]);
    expect(after.released[0]?.id).toBe(flaky);
  }, 60_000);

  test("mutation: without the quarantine the same run is red", () => {
    const r = run({ TOPICS_QUARANTINE_FILE: "" });
    expect(r.code).not.toBe(0);
    expect(existsSync(counter)).toBe(true);
  }, 60_000);
});

describe("the board's cards (server/services/main-ci-watch.ts)", () => {
  test("one card per entry, with the log and the deadline; one alarm card while the cap is crossed", async () => {
    const { quarantineCards } = await import("../server/services/main-ci-watch.ts");
    const state = applyEvents(emptyState(), [{ id: "tests/unit/home.test.ts", kind: "quarantine", cause: "unreached", log: "HOME=/srv/rh-1 not writable" }], ctx());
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

/** A non-test gate (a new advisory last night): red only when the diff reaches what it measures. */
describe("gate: a red the diff does not reach", () => {
  const repo = mkdtempSync(join(tmpdir(), "quarantine-gate-"));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, env: gitEnv() });
  git("init", "-q");
  writeFileSync(join(repo, "package.json"), "{}");
  git("add", "."); git("commit", "-qm", "a");
  const gate = (events: string) => Bun.spawnSync(["bun", "run", join(REPO, "scripts/ci-quarantine.ts"), "gate", "deps", "--base", "HEAD^1", "--reached", "(^|/)package\\.json$", "--", "sh", "-c", "echo new advisory; exit 1"], { cwd: repo, env: gitEnv({ TOPICS_QUARANTINE_EVENTS_OUT: events }) });

  test("diff elsewhere: green, recorded for quarantine; diff on the lockfile: red", () => {
    writeFileSync(join(repo, "ui.css"), "a{}");
    git("add", "."); git("commit", "-qm", "ui");
    const ev = join(repo, "out", "e.json");
    expect(gate(ev).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(ev, "utf8"))[0]).toMatchObject({ id: "gate:deps", kind: "quarantine", cause: "unreached" });
    writeFileSync(join(repo, "package.json"), '{"a":1}');
    git("add", "package.json"); git("commit", "-qm", "deps");
    expect(gate(join(repo, "out", "f.json")).exitCode).toBe(1);
  });
});
