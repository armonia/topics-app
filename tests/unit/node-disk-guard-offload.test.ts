/**
 * Node disk guard, offload working copies under the threshold. The behaviour is proven by
 * `deploy/permanent-node/test-node-disk-guard.sh` (GNU tools, Linux only); this file runs it where it can.
 * @covers SYSTEM-DISK-06, SYSTEM-DISK-10, SYSTEM-DISK-15
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = join(import.meta.dir, "..", "..", "deploy", "permanent-node");

// The script waits 3 s and walks fake trees, past bun's 5 s default.
test.skipIf(process.platform !== "linux")("the guard script passes against the repo guard", () => {
  const fake = mkdtempSync(join(tmpdir(), "topics-tt-guard-"));
  // The script checks the node's timer, and its first rounds read the node's folders: neither exists here.
  writeFileSync(join(fake, "systemctl"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(fake, "systemctl"), 0o755);
  try {
    const r = spawnSync("bash", [join(dir, "test-node-disk-guard.sh")], {
      env: {
        ...process.env,
        PATH: `${fake}:${process.env.PATH}`,
        G: join(dir, "node-disk-guard.sh"),
        NODE_DISK_OFFLOAD: join(fake, "off"),
        NODE_DISK_CARGO_SHARED: join(fake, "cargo"),
        NODE_DISK_TMP: join(fake, "tmp"),
        NODE_DISK_TOPICS_HOME: join(fake, "home"),
      },
      encoding: "utf8",
    });
    expect(r.stdout).not.toMatch(/^FAIL/m);
    expect(r.status).toBe(0);
  } finally {
    rmSync(fake, { recursive: true, force: true });
  }
}, 90_000);
