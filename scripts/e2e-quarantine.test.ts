/**
 * The e2e quarantine with an expiry: a listed spec is out of the merge queue command and in the
 * nightly one, a past expiry exits 1, and the list holds only the six specs of card 34f1a0dd.
 *
 * @covers QG-E2E-QUARANTINE-01
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  check, expiredEntries, loadQuarantine, malformedEntries, nightlySpecs, outcomes, queueSpecs, quarantinedGlobs,
  type QuarantineEntry,
} from "./e2e-quarantine.ts";
import { shardFileBody } from "./e2e-plan-shards.ts";

const REPO = resolve(import.meta.dir, "..");
const SIX = [
  "browser-native-host-sync.spec.ts", "tab-switch-instant.spec.ts", "project-tabs.spec.ts",
  "sidebar-motion.spec.ts", "cloud-session-server.spec.ts", "lan-same-origin.spec.ts",
];
const allSpecs = readdirSync(resolve(REPO, "tests/e2e")).filter((f) => f.endsWith(".spec.ts")).sort();
const entries = loadQuarantine();
const exists = (s: string) => existsSync(resolve(REPO, "tests/e2e", s));

describe("the list", () => {
  test("holds exactly the six specs of the card, each with reason, card and a 7 day expiry", () => {
    expect(entries.map((e) => e.spec).sort()).toEqual([...SIX].sort());
    expect(malformedEntries(entries, exists)).toEqual([]);
    for (const e of entries) expect(e.expires).toBe("2026-12-27");
  });
});

describe("the selector", () => {
  const queueCommand = shardFileBody(queueSpecs(allSpecs));
  const nightlyCommand = shardFileBody(nightlySpecs(allSpecs));
  test("a listed spec is missing from the queue command and present in the nightly command", () => {
    for (const spec of SIX) {
      expect(allSpecs).toContain(spec);
      expect(queueSpecs(allSpecs)).not.toContain(spec);
      expect(queueCommand).not.toContain(`tests/e2e/${spec.replace(/\./g, "\\.")}$`);
      expect(nightlySpecs(allSpecs)).toContain(spec);
      expect(nightlyCommand).toContain(`tests/e2e/${spec.replace(/\./g, "\\.")}$`);
    }
  });
  test("it drops only the listed specs", () => {
    expect(queueSpecs(allSpecs).length).toBe(allSpecs.length - SIX.length);
  });
  test("with an empty list nothing is dropped (the test goes red if the exclusion is removed)", () => {
    expect(queueSpecs(allSpecs, [])).toEqual(allSpecs);
  });
  test("the Playwright testIgnore of the queue tier carries the same specs", () => {
    expect(quarantinedGlobs(entries).sort()).toEqual(SIX.map((s) => `**/${s}`).sort());
    const config = readFileSync(resolve(REPO, "playwright.config.ts"), "utf8");
    expect(config).toContain("...NIGHTLY_ONLY_SPECS, ...QUARANTINED_SPECS]");
    expect(config).toContain("...QUARANTINED_SPECS,\n      ],");
  });
  test("the nightly has no tier and records the outcome", () => {
    const nightly = readFileSync(resolve(REPO, ".github/workflows/e2e-nightly.yml"), "utf8");
    expect(nightly).not.toMatch(/^\s*E2E_TIER:/m);
    expect(nightly).toContain("scripts/e2e-quarantine.ts report");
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
    const run = (day: string) => spawnSync("bun", ["run", "scripts/e2e-quarantine.ts", "check", "--today", day], { cwd: REPO, encoding: "utf8" });
    expect(run("2026-12-28").status).toBe(1);
    expect(run("2026-12-20").status).toBe(0);
  });
  test("a missing reason or a spec that does not exist is malformed", () => {
    expect(malformedEntries([{ ...e, reason: "" }], () => true).length).toBe(1);
    expect(malformedEntries([e], () => false).length).toBe(1);
  });
});

describe("the nightly record", () => {
  test("counts the statuses of the listed specs only", () => {
    const report = { suites: [{ file: "lan-same-origin.spec.ts", suites: [], specs: [
      { file: "lan-same-origin.spec.ts", tests: [{ status: "flaky" }, { status: "expected" }] },
      { file: "chat.spec.ts", tests: [{ status: "expected" }] },
    ] }] };
    expect([...outcomes(report, entries)]).toEqual([["lan-same-origin.spec.ts", { flaky: 1, expected: 1 }]]);
  });
});
