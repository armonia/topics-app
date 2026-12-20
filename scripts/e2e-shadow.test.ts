/**
 * The e2e shadow quarantine: it records a test that failed and then passed on the same commit, with the
 * REAL shape of Playwright's JSON report, and it changes no outcome of CI.
 *
 * @covers QG-E2E-SHADOW-01
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { extractFlakes, mergeShadow, SHADOW_KEEP_DAYS, type PwReport } from "./e2e-shadow.ts";

const REPO = resolve(import.meta.dir, "..");
const NOW = new Date("2026-12-19T10:00:00Z");
const ctx = { sha: "abc", run: "https://x/runs/1", shard: "3", now: NOW };

// The shape `playwright test --reporter=json` writes: suites (file) > suites (describe) > specs > tests > results.
const result = (status: string, retry: number, message?: string) => ({ workerIndex: 0, status, duration: 10, retry, startTime: "2026-12-19T09:00:00.000Z", attachments: [], ...(message ? { error: { message }, errors: [{ message }] } : {}) });
const report: PwReport = {
  config: {}, errors: [],
  suites: [{
    title: "chat.spec.ts", file: "chat.spec.ts", column: 0, line: 0,
    specs: [],
    suites: [{
      title: "chat", file: "chat.spec.ts", column: 6, line: 4,
      specs: [
        { title: "flaky one", ok: true, tags: [], id: "a", file: "chat.spec.ts", line: 9, column: 3,
          tests: [{ timeout: 30000, annotations: [], expectedStatus: "passed", projectId: "chromium", projectName: "chromium", status: "flaky",
            results: [result("failed", 0, "\u001b[31mTimeout 10000ms\u001b[39m waiting for locator"), result("passed", 1)] }] },
        { title: "always green", ok: true, tags: [], id: "b", file: "chat.spec.ts", line: 20, column: 3,
          tests: [{ projectName: "chromium", status: "expected", results: [result("passed", 0)] }] },
        { title: "really red", ok: false, tags: [], id: "c", file: "chat.spec.ts", line: 30, column: 3,
          tests: [{ projectName: "chromium", status: "unexpected", results: [result("failed", 0, "boom"), result("timedOut", 1, "boom"), result("failed", 2, "boom")] }] },
        { title: "skipped", ok: true, tags: [], id: "d", file: "chat.spec.ts", line: 40, column: 3,
          tests: [{ projectName: "chromium", status: "skipped", results: [{ status: "skipped", retry: 0 }] }] },
      ],
    }],
  }],
};

describe("extractFlakes", () => {
  test("a test red and then green on the same commit is recorded; red-every-time, green and skipped are not", () => {
    const f = extractFlakes(report, ctx);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ file: "chat.spec.ts", title: "flaky one", project: "chromium", attempts: 2, failedAttempts: 1, sha: "abc", shard: "3", run: "https://x/runs/1" });
    expect(f[0]!.error).toBe("Timeout 10000ms waiting for locator");
  });

  test("a green first and red later is not a flake; an empty or odd report sees nothing", () => {
    const odd: PwReport = { suites: [{ specs: [{ title: "t", file: "f.spec.ts", tests: [{ results: [result("passed", 0), result("failed", 1, "x")] }] }] }] };
    expect(extractFlakes(odd, ctx)).toEqual([]);
    expect(extractFlakes({}, ctx)).toEqual([]);
  });
});

describe("mergeShadow", () => {
  test("appends, de-duplicates the same run, and drops what is older than the keep window", () => {
    const [e] = extractFlakes(report, ctx);
    const old = { ...e!, run: "old", at: new Date(NOW.getTime() - (SHADOW_KEEP_DAYS + 1) * 86_400_000).toISOString() };
    const s1 = mergeShadow({ since: "2026-12-01T00:00:00Z", flakes: [old] }, [e!], NOW);
    expect(s1.flakes).toEqual([e!]);
    expect(mergeShadow(s1, [e!], NOW).flakes).toHaveLength(1);
    expect(s1.since).toBe("2026-12-01T00:00:00Z");
  });
});

describe("in the shadow no outcome of CI changes", () => {
  const run = (...args: string[]) => spawnSync("bun", ["run", "scripts/e2e-shadow.ts", ...args], { cwd: REPO, encoding: "utf8" });

  test("record exits 0 on flaky, red and unreadable reports, writes only its --out and never quarantine.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-shadow-"));
    const reports = join(dir, "sub"); mkdirSync(reports);
    writeFileSync(join(reports, "report-1.json"), JSON.stringify(report));
    writeFileSync(join(reports, "report-2.json"), "{ not json");
    const out = join(dir, "events", "e2e-3.json");
    const r = run("record", "--reports", reports, "--sha", "abc", "--run", "https://x/runs/1", "--shard", "3", "--out", out);
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual(["events", "sub"]);
    expect(existsSync(join(dir, "quarantine.json"))).toBe(false);
    expect(run("record", "--reports", join(dir, "missing"), "--sha", "a").status).toBe(0);
  });

  test("merge writes e2e-shadow.json from the events", () => {
    const dir = mkdtempSync(join(tmpdir(), "e2e-shadow-"));
    const events = join(dir, "events"); mkdirSync(events);
    writeFileSync(join(events, "e2e-3.json"), JSON.stringify(extractFlakes(report, { ...ctx, now: new Date() })));
    const state = join(dir, "e2e-shadow.json");
    expect(run("merge", "--state", state, "--events", events).status).toBe(0);
    expect(JSON.parse(readFileSync(state, "utf8")).flakes).toHaveLength(1);
  });

  test("ci.yml: the recording steps never fail a job, the new job is a push and merge_group continue-on-error that nothing waits for", () => {
    const workflow = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
    const step = workflow.slice(workflow.indexOf("- name: Record the e2e tests that failed"), workflow.indexOf("- name: Upload what the e2e shadow saw"));
    expect(step).toContain("continue-on-error: true");
    const up = workflow.slice(workflow.indexOf("- name: Upload what the e2e shadow saw"), workflow.indexOf("IL TIER PR NON E' TUTTA LA SUITE"));
    expect(up).toContain("continue-on-error: true");
    const job = workflow.slice(workflow.indexOf("\n  e2e-shadow:\n"), workflow.indexOf("\n  quarantine-cap:\n"));
    expect(job).toContain("continue-on-error: true");
    expect(job).toContain("github.event_name == 'push'");
    expect(job).toContain("github.event_name == 'merge_group'");
    expect(job).toContain("needs.e2e.result");
    expect(step).toContain("github.event_name == 'merge_group'");
    expect(up).toContain("github.event_name == 'merge_group'");
    expect(job).not.toContain("quarantine.json");
    expect(workflow.match(/needs: \[[^\]]*e2e-shadow[^\]]*\]/g)).toBeNull();
  });
});
