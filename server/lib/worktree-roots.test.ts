/**
 * Worktree roots: a topic whose cwd is a linked worktree resolves to the registered project.
 *
 * @covers TOPIC-02
 */
import { describe, test, expect, spyOn } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { worktreeRootsFor } from "./worktree-roots";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore", env: gitEnv() });

describe("worktreeRootsFor", () => {
  test("maps a linked worktree to its registered main checkout", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "wtroots-")));
    try {
      const main = join(base, "app");
      const linked = join(base, "app-flows");
      execFileSync("git", ["init", "-q", main], { env: gitEnv() });
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      git(main, "worktree", "add", "-q", "-b", "flows", linked);
      expect(await worktreeRootsFor([linked, main], new Set([main, linked]))).toEqual({ [linked]: main });
      expect(await worktreeRootsFor([linked, main], new Set([main]))).toEqual({ [linked]: main });
      expect(await worktreeRootsFor([linked], new Set())).toEqual({});
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("asks git about many cold paths a few at a time, not all at once (card 85900bf0)", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "wtroots-many-")));
    const realSpawn = Bun.spawn.bind(Bun);
    let inFlight = 0;
    let peak = 0;
    const spy = spyOn(Bun, "spawn").mockImplementation(((...a: Parameters<typeof Bun.spawn>) => {
      const proc = realSpawn(...a);
      inFlight++;
      peak = Math.max(peak, inFlight);
      void proc.exited.then(() => { inFlight--; });
      return proc;
    }) as typeof Bun.spawn);
    try {
      const paths = Array.from({ length: 24 }, (_, i) => join(base, `p${i}`));
      await worktreeRootsFor(paths, new Set());
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(4);
    } finally {
      spy.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
