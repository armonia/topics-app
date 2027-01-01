/**
 * The hourly cleanup of the permanent node: it moves finished worktrees to the Trash and keeps what only they hold.
 * The behaviour is proven by `deploy/cloud-node/test-node-worktree-prune.sh` (GNU tools, /proc, not root); this file
 * runs it where it can.
 * @covers WORKTREE-09
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "the node cleanup moves finished worktrees to the Trash and keeps what only they hold",
  () => {
    const script = join(import.meta.dir, "..", "..", "deploy", "cloud-node", "test-node-worktree-prune.sh");
    const r = spawnSync("bash", [script], { encoding: "utf8" });
    expect(r.stdout).not.toMatch(/^FAIL/m);
    expect(r.stdout).toMatch(/^ok {3}the folder is whole in the Trash$/m);
    expect(r.status).toBe(0);
  },
  120_000,
);
