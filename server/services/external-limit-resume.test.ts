/**
 * @covers EXTLIMIT-01
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLimitStop, runExternalLimitResume } from "./external-limit-resume";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const entry = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "assistant", isApiErrorMessage: true, entrypoint: "cli", cwd: "/w", timestamp: "2026-12-06T09:00:00Z",
    message: { content: [{ type: "text", text: "You've hit your limit · resets 10am (UTC)" }] }, ...over });

describe("parseLimitStop", () => {
  test("reads the reset from the message, relative to the stop", () => {
    const s = parseLimitStop(entry(), "abc");
    expect(s?.resetMs).toBe(Date.parse("2026-12-06T10:00:00Z"));
    expect(s?.cwd).toBe("/w");
  });
  test("a later message means the session went on", () => {
    expect(parseLimitStop(entry() + "\n" + JSON.stringify({ type: "user", message: { content: "go" } }), "abc")).toBeNull();
  });
  test("a spend limit is never resumed", () => {
    const msg = { content: [{ type: "text", text: "You've hit your spend limit" }] };
    expect(parseLimitStop(entry({ message: msg }), "abc")).toBeNull();
  });
  test("desktop or sdk entrypoints are left alone", () => {
    expect(parseLimitStop(entry({ entrypoint: "sdk-cli" }), "abc")).toBeNull();
  });
});

describe("runExternalLimitResume", () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "elr-"));
    const dir = join(root, "projects", "p");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "abc.jsonl");
    writeFileSync(file, entry() + "\n");
    const t = (NOW - 3 * 3600_000) / 1000;
    utimesSync(file, t, t);
    return { root, projectsDir: join(root, "projects"), statePath: join(root, "state.json") };
  }
  test("resumes once per stop, skips known sessions", async () => {
    const { root, projectsDir, statePath } = setup();
    const calls: string[] = [];
    const deps = { projectsDir, statePath, now: () => NOW, knownSessionIds: () => [] as string[],
      resume: async (s: { sessionId: string }) => { calls.push(s.sessionId); return true; } };
    expect(await runExternalLimitResume(deps)).toEqual(["abc"]);
    expect(await runExternalLimitResume(deps)).toEqual([]);
    expect(calls).toEqual(["abc"]);
    rmSync(statePath);
    expect(await runExternalLimitResume({ ...deps, knownSessionIds: () => ["abc"] })).toEqual([]);
    rmSync(root, { recursive: true });
  });
  test("waits for the reset", async () => {
    const { root, projectsDir, statePath } = setup();
    const r = await runExternalLimitResume({ projectsDir, statePath, now: () => Date.parse("2026-12-06T09:30:00Z") - 0,
      knownSessionIds: () => [], resume: async () => true });
    expect(r).toEqual([]);
    rmSync(root, { recursive: true });
  });
});
