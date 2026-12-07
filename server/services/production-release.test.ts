/**
 * @covers KANBAN-140
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishPendingRelease, readPendingRelease, releaseToProduction, type ReleaseDeps, type WindowReading } from "./production-release";

const COMMIT = "a".repeat(40);
const BOOT = "b".repeat(40);

function rig(opts: { changed: string[]; readings?: WindowReading[]; ancestor?: boolean; ffFails?: boolean; buildFails?: boolean; capMs?: number }) {
  const workDir = mkdtempSync(join(tmpdir(), "release-test-"));
  const calls: string[] = [];
  const readings = [...(opts.readings ?? [{ working: false, unrecoverable: 0, lossless: false }])];
  let clock = 0;
  const deps: ReleaseDeps = {
    run: async (argv) => {
      const line = argv.join(" ");
      calls.push(line);
      if (line.startsWith("git rev-parse HEAD")) return { code: 0, stdout: BOOT };
      if (line.startsWith("git merge-base")) return { code: opts.ancestor === false ? 1 : 0, stdout: "" };
      if (line.startsWith("git merge --ff-only")) return { code: opts.ffFails ? 1 : 0, stdout: "", stderr: "diverged" };
      if (line.startsWith("git diff")) return { code: 0, stdout: opts.changed.join("\n") };
      if (line.startsWith("bun run scripts/build-client.ts")) {
        if (opts.buildFails) return { code: 1, stdout: "", stderr: "tsc error" };
        const out = argv[argv.length - 1];
        await Bun.write(join(out, "index.html"), "<html></html>");
      }
      return { code: 0, stdout: "" };
    },
    bootCommit: BOOT,
    reading: async () => readings.length > 1 ? readings.shift() as WindowReading : readings[0],
    requestRestart: () => { calls.push("RESTART"); },
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    log: () => {},
    workDir,
    linkModules: () => {},
    windowCapMs: opts.capMs ?? 60_000,
    pollMs: 10_000,
  };
  return { deps, calls, workDir, done: () => rmSync(workDir, { recursive: true, force: true }) };
}

const published: string[] = [];
const publish = (staging: string, publicDir: string) => { published.push(`${staging}->${publicDir}`); return { broken: null }; };

describe("releaseToProduction", () => {
  test("does nothing when the setting is empty", async () => {
    const r = rig({ changed: ["server/a.ts"] });
    expect(await releaseToProduction({ checkout: "  ", commit: COMMIT, publish }, r.deps)).toEqual({ status: "disabled" });
    expect(r.calls).toEqual([]);
    r.done();
  });

  test("a server change fast-forwards, builds clean, waits for the window and then restarts", async () => {
    const r = rig({
      changed: ["server/a.ts", "client/src/x.tsx"], ancestor: false,
      readings: [{ working: true, unrecoverable: 0, lossless: false }, { working: false, unrecoverable: 0, lossless: false }],
    });
    const out = await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps);
    expect(out.status).toBe("restart-requested");
    const order = r.calls.map((c) => c.split(" ").slice(0, 3).join(" "));
    expect(order.indexOf("git merge --ff-only")).toBeLessThan(order.indexOf("git worktree add"));
    expect(order.indexOf("git worktree add")).toBeLessThan(order.indexOf("RESTART"));
    expect(readPendingRelease(r.workDir)?.commit).toBe(COMMIT);
    r.done();
  });

  test("a lossless restart waits only for turns that would not come back", async () => {
    const r = rig({ changed: ["server/a.ts"], readings: [{ working: true, unrecoverable: 0, lossless: true }] });
    expect((await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps)).status).toBe("restart-requested");
    r.done();
  });

  test("a window that never opens gives the restart up at the cap and leaves no marker", async () => {
    const r = rig({ changed: ["server/a.ts"], readings: [{ working: true, unrecoverable: 1, lossless: false }], capMs: 30_000 });
    const out = await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps);
    expect(out.status).toBe("window-cap");
    expect(r.calls).not.toContain("RESTART");
    expect(readPendingRelease(r.workDir)).toBeNull();
    r.done();
  });

  test("a client-only change publishes at once and does not restart", async () => {
    published.length = 0;
    const r = rig({ changed: ["client/src/x.tsx"] });
    expect((await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps)).status).toBe("published-client");
    expect(published).toHaveLength(1);
    expect(published[0]).toEndWith("->/prod/public");
    expect(r.calls).not.toContain("RESTART");
    r.done();
  });

  test("a failed build stops the chain before any restart", async () => {
    const r = rig({ changed: ["server/a.ts", "client/src/x.tsx"], buildFails: true });
    expect((await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps)).status).toBe("build-failed");
    expect(r.calls).not.toContain("RESTART");
    r.done();
  });

  test("a checkout that cannot fast-forward is refused", async () => {
    const r = rig({ changed: ["server/a.ts"], ancestor: false, ffFails: true });
    expect((await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps)).status).toBe("checkout-refused");
    expect(r.calls.some((c) => c.startsWith("git worktree"))).toBe(false);
    r.done();
  });

  test("docs only: nothing to release", async () => {
    const r = rig({ changed: ["docs/a.md"] });
    expect((await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps)).status).toBe("nothing-to-release");
    r.done();
  });
});

describe("finishPendingRelease", () => {
  test("a server booted on the landed commit publishes the staged bundle and clears the marker", async () => {
    published.length = 0;
    const r = rig({ changed: ["server/a.ts", "client/src/x.tsx"] });
    await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps);
    const staging = readPendingRelease(r.workDir)?.staging as string;
    expect(existsSync(staging)).toBe(true);
    const out = finishPendingRelease({ workDir: r.workDir, bootCommit: COMMIT, log: () => {} }, publish);
    expect(out).toEqual({ status: "verified", commit: COMMIT, published: true });
    expect(published).toHaveLength(1);
    expect(readPendingRelease(r.workDir)).toBeNull();
    r.done();
  });

  test("a marker for another commit is stale and publishes nothing", async () => {
    published.length = 0;
    const r = rig({ changed: ["server/a.ts", "client/src/x.tsx"] });
    await releaseToProduction({ checkout: "/prod", commit: COMMIT, publish }, r.deps);
    const out = finishPendingRelease({ workDir: r.workDir, bootCommit: "c".repeat(40), log: () => {} }, publish);
    expect(out.status).toBe("stale");
    expect(published).toHaveLength(0);
    r.done();
  });

  test("no marker, no work", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-test-"));
    expect(finishPendingRelease({ workDir: dir, bootCommit: COMMIT, log: () => {} }, publish)).toEqual({ status: "none" });
    rmSync(dir, { recursive: true, force: true });
  });
});
