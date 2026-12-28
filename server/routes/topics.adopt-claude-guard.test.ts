/**
 * THE CHILD OF THE ADOPT-CLAUDE SUITE NEVER STARTS ANOTHER ONE.
 * @covers EXTSESS-04
 *
 * `topics.adopt-claude.test.ts` runs itself again in a child with a temporary
 * home. When the child could not tell it was the child (on Windows `homedir()`
 * reads USERPROFILE, not HOME) it started another copy of itself, and so on:
 * 141 processes in two minutes. Here the child is faked with a home that is not
 * the temporary one: it must fail at once and run nothing. It lives in a file
 * of its own so that a broken guard cannot make this test start itself again.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("a child without the temporary home fails at once instead of relaunching", () => {
  // Never the real home: a broken guard would go on and run the suite in it.
  const home = mkdtempSync(join(tmpdir(), "not-the-fake-home-"));
  try {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ADOPT_CLAUDE_CHILD: "1",
      HOME: home,
      USERPROFILE: home,
    };
    delete env.DATA_DIR;
    const target = join(import.meta.dir, "topics.adopt-claude.test.ts");
    const out = Bun.spawnSync(["bun", "test", target], { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
    const log = out.stdout.toString() + out.stderr.toString();
    expect(log).toContain("refusing to relaunch");
    expect(log).not.toMatch(/\b[1-9]\d* pass\b/);
    expect(out.exitCode).not.toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
