/**
 * @covers HEAVY-REMOTE-01, HEAVY-REMOTE-02
 */
import { describe, expect, test } from "bun:test";
import type { CheckRun, ReviewCheck } from "../../shared/board-contract";
import { isHeavyCheck, remoteCommand, withRemoteFallback } from "./remote-check";

const TEMPLATE = "contact-node {cwd} {cmd}";
const heavy: ReviewCheck = { name: "e2e", cmd: "bun run test:e2e" };
type O = { cwd: string; timeoutMs: number; signal?: AbortSignal };
const opts: O = { cwd: "/w", timeoutMs: 20 * 60_000 };

function run(over: Partial<CheckRun>): CheckRun {
  return { name: "x", cmd: "x", ok: true, code: 0, ms: 1, timedOut: false, tail: "", ...over } as CheckRun;
}

describe("remote heavy checks", () => {
  test("builds are heavy too; lint and typecheck stay local", () => {
    expect(isHeavyCheck("bun run build")).toBe(true);
    expect(isHeavyCheck("bun run typecheck")).toBe(false);
    expect(isHeavyCheck("bun run lint")).toBe(false);
  });

  test("contact exits 255: the check runs locally", async () => {
    const seen: string[] = [];
    const exec = withRemoteFallback<O>(async (c) => {
      seen.push(c.cmd);
      return c.cmd.startsWith("contact-node") ? run({ ok: false, code: 255 }) : run({ cmd: c.cmd });
    }, TEMPLATE);
    const r = await exec(heavy, opts);
    expect(r.ok).toBe(true);
    expect(r.ranOn).toBe("local");
    expect(seen.at(-1)).toBe("bun run test:e2e");
  });

  test("node never answers: local within the short deadline", async () => {
    const exec = withRemoteFallback<O>(
      (c) => (c.cmd.startsWith("contact-node") ? new Promise<CheckRun>(() => {}) : Promise.resolve(run({}))),
      TEMPLATE,
      50,
    );
    const t0 = Date.now();
    const r = await exec(heavy, opts);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.ranOn).toBe("local");
  });

  test("node answers but the check fails: stays failed, no local rerun", async () => {
    let locals = 0;
    const exec = withRemoteFallback<O>(async (c) => {
      if (!c.cmd.startsWith("contact-node")) { locals++; return run({}); }
      return c.cmd.includes("'true'") ? run({}) : run({ ok: false, code: 1 });
    }, TEMPLATE);
    const r = await exec(heavy, opts);
    expect(r.ok).toBe(false);
    expect(r.ranOn).toBe("remote");
    expect(locals).toBe(0);
  });

  test("empty template or light check: untouched", async () => {
    const calls: string[] = [];
    const inner = async (c: ReviewCheck) => { calls.push(c.cmd); return run({}); };
    expect(withRemoteFallback<O>(inner, "")).toBe(inner);
    await withRemoteFallback<O>(inner, "")(heavy, opts);
    await withRemoteFallback<O>(inner, TEMPLATE)({ name: "l", cmd: "bun run lint" }, opts);
    expect(calls).toEqual(["bun run test:e2e", "bun run lint"]);
  });

  test("separate light probe: the check goes remote even if the queue command is slow to start", async () => {
    const seen: string[] = [];
    const exec = withRemoteFallback<O>(async (c) => {
      seen.push(c.cmd);
      // The queue command never answers a contact within the deadline; the probe does.
      if (c.cmd.startsWith("contact-node") && c.cmd.includes("'true'")) return new Promise<CheckRun>(() => {});
      return run({});
    }, TEMPLATE, 50, "ping-node {cwd}");
    const r = await exec(heavy, opts);
    expect(r.ranOn).toBe("remote");
    expect(seen[0]).toBe("ping-node '/w'");
    expect(seen.at(-1)).toContain("contact-node '/w' 'bun run test:e2e'");
  });

  test("a cwd containing {cmd} is not substituted twice", () => {
    expect(remoteCommand("node {cwd} {cmd}", "/w/{cmd}", "x y")).toBe("node '/w/{cmd}' 'x y'");
  });
});
