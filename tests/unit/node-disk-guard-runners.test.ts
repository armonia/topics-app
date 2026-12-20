/**
 * Node disk guard, runner basins: stale `_diag` logs and identical files across runner homes.
 * The behaviour itself is proven by `deploy/permanent-node/test-node-disk-guard-runners.sh`
 * (GNU tools, Linux only); this file keeps it wired to the spec and runs it where it can.
 * @covers SYSTEM-DISK-05
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dir, "..", "..", "deploy", "permanent-node");
const guard = readFileSync(join(dir, "node-disk-guard.sh"), "utf8");

test("the guard prunes _diag after 3 days and dedups files of at least 1 MB, always dry-aware", () => {
  expect(guard).toMatch(/runner_diag\(\)/);
  expect(guard).toMatch(/DIAG_DAYS:-3/);
  expect(guard).toMatch(/hardlink -o -t -s 1M/);
  expect(guard).toMatch(/hardlink -n -o -t -s 1M/);
});

const hasSharedInode = process.platform === "linux" && spawnSync("sh", ["-c", "command -v hardlink"]).status === 0;

if (hasSharedInode) {
  test("the runner basins script passes against the repo guard", () => {
    const r = spawnSync("bash", [join(dir, "test-node-disk-guard-runners.sh")], {
      env: { ...process.env, G: join(dir, "node-disk-guard.sh") },
      encoding: "utf8",
    });
    expect(r.stdout).not.toMatch(/^FAIL/m);
    expect(r.status).toBe(0);
  });
}
