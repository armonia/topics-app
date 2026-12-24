/**
 * The e2e quarantine with an expiry: a listed spec is out of the merge queue command and in the
 * nightly one, a past expiry exits 1, and the list holds only the spec the reviewer kept.
 *
 * @covers QG-E2E-QUARANTINE-01
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  check, expiredEntries, loadQuarantine, malformedEntries, nightlySpecs, outcomes, queueSpecs, quarantinedGlobs,
  type QuarantineEntry,
} from "./e2e-quarantine.ts";
import { shardFileBody } from "./e2e-plan-shards.ts";

const REPO = resolve(import.meta.dir, "..");
// Only the spec with a real red in the queue and a cure card; the other five of the first draft are out.
const LISTED = ["sw-navigation-preload.spec.ts"];
const allSpecs = readdirSync(resolve(REPO, "tests/e2e")).filter((f) => f.endsWith(".spec.ts")).sort();
const entries = loadQuarantine();
const exists = (s: string) => existsSync(resolve(REPO, "tests/e2e", s));

describe("the list", () => {
  test("holds exactly the listed spec, with reason, its cure card and a 7 day expiry", () => {
    expect(entries.map((e) => e.spec).sort()).toEqual([...LISTED].sort());
    expect(malformedEntries(entries, exists)).toEqual([]);
    for (const e of entries) expect(e.expires).toBe("2026-12-27");
  });
});

describe("the selector", () => {
  const queueCommand = shardFileBody(queueSpecs(allSpecs));
  const nightlyCommand = shardFileBody(nightlySpecs(allSpecs));
  test("a listed spec is missing from the queue command and present in the nightly command", () => {
    for (const spec of LISTED) {
      expect(allSpecs).toContain(spec);
      expect(queueSpecs(allSpecs)).not.toContain(spec);
      expect(queueCommand).not.toContain(`tests/e2e/${spec.replace(/\./g, "\\.")}$`);
      expect(nightlySpecs(allSpecs)).toContain(spec);
      expect(nightlyCommand).toContain(`tests/e2e/${spec.replace(/\./g, "\\.")}$`);
    }
  });
  test("it drops only the listed specs", () => {
    expect(queueSpecs(allSpecs).length).toBe(allSpecs.length - LISTED.length);
  });
  test("with an empty list nothing is dropped (the test goes red if the exclusion is removed)", () => {
    expect(queueSpecs(allSpecs, [])).toEqual(allSpecs);
  });
  test("the Playwright testIgnore of the queue tier carries the same specs", () => {
    expect(quarantinedGlobs(entries).sort()).toEqual(LISTED.map((s) => `**/${s}`).sort());
    const config = readFileSync(resolve(REPO, "playwright.config.ts"), "utf8");
    expect(config).toContain("...NIGHTLY_ONLY_SPECS, ...QUARANTINED_SPECS]");
    expect(config).toContain("...QUARANTINED_SPECS,\n      ],");
  });
  test("the real plan script: the queue tier drops the listed spec, the nightly plan keeps it", () => {
    const plan = (tier: string) => {
      const out = mkdtempSync(resolve(tmpdir(), "e2e-plan-"));
      // `playwright test --list` is the plan's only input: a stub `npx` answers it with every spec of tests/e2e,
      // so the test reaches the real E2E_TIER branch of the plan script without Playwright installed.
      const bin = mkdtempSync(resolve(tmpdir(), "e2e-bin-"));
      const listing = JSON.stringify({ suites: allSpecs.map((f) => ({ file: f, specs: [{ file: f }] })) });
      writeFileSync(resolve(bin, "listing.json"), listing);
      writeFileSync(resolve(bin, "npx"), `#!/bin/sh\ncat "${resolve(bin, "listing.json")}"\n`, { mode: 0o755 });
      const env = { ...process.env, E2E_TIER: tier, PATH: `${bin}:${process.env.PATH}` };
      const r = spawnSync("bun", ["run", "scripts/e2e-plan-shards.ts", "4", "--out", out], { cwd: REPO, encoding: "utf8", env });
      expect(r.status).toBe(0);
      return readdirSync(out).map((f) => readFileSync(resolve(out, f), "utf8")).join("\n");
    };
    const queue = plan("pr");
    const nightly = plan("");
    for (const spec of LISTED) {
      const selector = `tests/e2e/${spec.replace(/\./g, "\\.")}$`;
      expect(queue).not.toContain(selector);
      expect(nightly).toContain(selector);
    }
  });
  test("playwright.config.ts: every PR-tier testIgnore that lists the nightly-only specs also lists the quarantine", () => {
    const config = readFileSync(resolve(REPO, "playwright.config.ts"), "utf8");
    expect(config).toContain("const QUARANTINED_SPECS = IS_PR ? quarantinedGlobs() : [];");
    expect(config.match(/IS_PR \? (\[\.\.\.)?NIGHTLY_ONLY_SPECS/g)?.length).toBe(config.match(/\.\.\.QUARANTINED_SPECS/g)?.length);
  });
  test("the library has no ESM-only meta property: playwright.config.ts imports it and Node 20 cannot load it otherwise", () => {
    expect(readFileSync(resolve(REPO, "scripts/e2e-quarantine.ts"), "utf8")).not.toMatch(/import\s*\.\s*meta/);
  });
  test("the nightly has no tier and records the outcome", () => {
    const nightly = readFileSync(resolve(REPO, ".github/workflows/e2e-nightly.yml"), "utf8");
    expect(nightly).not.toMatch(/^\s*E2E_TIER:/m);
    expect(nightly).toContain("scripts/e2e-quarantine-cli.ts report");
  });
  test("the queue plan runs in the pr tier", () => {
    const ci = readFileSync(resolve(REPO, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/e2e-plan-shards\.ts 16[\s\S]*?E2E_TIER: pr/);
  });
});

describe("the expiry", () => {
  const e: QuarantineEntry = { spec: "x.spec.ts", reason: "r", card: "c", expires: "2026-12-27" };
  test("the day of expiry is valid, the day after is not", () => {
    expect(expiredEntries([e], "2026-12-27")).toEqual([]);
    expect(expiredEntries([e], "2026-12-28")).toEqual([e]);
  });
  test("check exits 1 past the expiry and 0 before", () => {
    expect(check([e], "2026-12-28", () => true).code).toBe(1);
    expect(check([e], "2026-12-27", () => true).code).toBe(0);
  });
  test("the command exits 1 for the real list with a date past the expiry, 0 today", () => {
    const run = (day: string) => spawnSync("bun", ["run", "scripts/e2e-quarantine-cli.ts", "check", "--today", day], { cwd: REPO, encoding: "utf8" });
    expect(run("2026-12-28").status).toBe(1);
    expect(run("2026-12-23").status).toBe(0);
  });
  test("a missing list file or a list without an entries array is an error, not an empty list", () => {
    const dir = mkdtempSync(resolve(tmpdir(), "e2e-q-"));
    expect(() => loadQuarantine(resolve(dir, "absent.json"))).toThrow();
    const wrong = resolve(dir, "wrong.json");
    writeFileSync(wrong, JSON.stringify({ entrys: [] }));
    expect(() => loadQuarantine(wrong)).toThrow();
  });
  test("a missing reason or a spec that does not exist is malformed", () => {
    expect(malformedEntries([{ ...e, reason: "" }], () => true).length).toBe(1);
    expect(malformedEntries([e], () => false).length).toBe(1);
  });
});

describe("the nightly record", () => {
  test("counts the statuses of the listed specs only", () => {
    const listed: QuarantineEntry[] = [{ spec: "session-consumption.spec.ts", reason: "r", card: "c", expires: "2026-12-27" }];
    const report = { suites: [{ file: "session-consumption.spec.ts", suites: [], specs: [
      { file: "session-consumption.spec.ts", tests: [{ status: "flaky" }, { status: "expected" }] },
      { file: "chat.spec.ts", tests: [{ status: "expected" }] },
    ] }] };
    expect([...outcomes(report, listed)]).toEqual([["session-consumption.spec.ts", { flaky: 1, expected: 1 }]]);
  });
});
