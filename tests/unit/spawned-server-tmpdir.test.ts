/**
 * A server a test spawns gets an env built from scratch. If that env forgets
 * `TMPDIR`, the child's `os.tmpdir()` is the real `/tmp`: on a runner with a
 * `claude` on PATH the server wrote `/tmp/topics-mcp` there and the unit runner
 * failed shards 0 and 3 of three merge groups in a row (23/12), with no red test.
 *
 * @covers GATE-13
 */
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnedServerHostEnv } from "../integration/helpers";

test("a spawned server writes its temp files in the test's own TMPDIR", () => {
  const before = process.env.TMPDIR;
  const own = realpathSync(mkdtempSync(join(tmpdir(), "spawned-tmp-")));
  try {
    process.env.TMPDIR = own;
    const child = Bun.spawnSync([process.execPath, "-e", 'process.stdout.write(require("node:os").tmpdir())'], {
      env: { PATH: process.env.PATH ?? "", ...spawnedServerHostEnv() },
    });
    expect(child.stdout.toString()).toBe(own);
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(own, { recursive: true, force: true });
  }
});
