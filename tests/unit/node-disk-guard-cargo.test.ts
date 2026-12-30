/**
 * Node disk guard, cargo targets and the emergency on the shared cargo folders. The behaviour is proven by
 * `deploy/permanent-node/test-node-disk-guard-cargo.sh` (GNU tools, flock, /proc: Linux only); this file runs it
 * where it can.
 * @covers SYSTEM-DISK-13
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const dir = join(import.meta.dir, "..", "..", "deploy", "permanent-node");

// The script waits a few seconds for its helper processes and walks fake trees, past bun's 5 s default.
test.skipIf(process.platform !== "linux")(
  "the cargo guard script passes against the repo guard",
  () => {
    const r = spawnSync("bash", [join(dir, "test-node-disk-guard-cargo.sh")], {
      env: { ...process.env, G: join(dir, "node-disk-guard.sh") },
      encoding: "utf8",
    });
    expect(r.stdout).not.toMatch(/^FAIL/m);
    expect(r.stdout).toMatch(/^ok {3}a cargo born while du measures keeps the folder$/m);
    expect(r.status).toBe(0);
  },
  240_000,
);
