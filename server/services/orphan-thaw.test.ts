/**
 * WHAT THE ROUND READS FROM OTHER MODULES, checked against what they write: the
 * pids a live freeze holds come from the real ledger, and the mark of a check
 * from the real runner of the delivery checks.
 *
 * @covers KANBAN-FROZEN-ORPHAN-01
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FREEZE_MAX_MS } from "../../shared/swap-freeze";
import { CHECK_RUN_ENV, readEnvOrigin } from "../lib/detached-lineage";
import { heldByLedger } from "./orphan-thaw";
import { runReviewChecks } from "./review-checks";
import { createSwapFreezeLedger } from "./swap-freeze-ledger";

describe("what a live freeze holds", () => {
  test("its pids and groups are held until the cap, and no longer once released", () => {
    let text: string | null = null;
    const ledger = createSwapFreezeLedger({ read: () => text, write: (next) => { text = next; }, log: () => {} });
    ledger.begin({ treeId: "t:1", sessionKey: "topic:t", frozenAt: 5, root: { pid: 10, lstart: "a" } });
    ledger.addBatch("t:1", { groups: [{ pgid: 20, leaderLstart: "b" }], pids: [{ pid: 11, lstart: "c" }, { pid: 12, lstart: "d" }] });
    expect(heldByLedger(ledger.snapshot(), 5 + FREEZE_MAX_MS - 1)).toEqual(new Set([11, 12, 20]));
    expect(heldByLedger(ledger.snapshot(), 5 + FREEZE_MAX_MS).size).toBe(0);
    ledger.release("t:1");
    expect(heldByLedger(ledger.snapshot(), 6).size).toBe(0);
  });
});

// Linux only: macOS hides the environment of `/bin/sh`.
describe.skipIf(process.platform !== "linux")("the mark of a delivery check", () => {
  test("the runner leaves on its command the mark the round reads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "check-mark-"));
    // Run under a check of the server, the inherited mark would answer for the runner.
    const inherited = process.env[CHECK_RUN_ENV];
    delete process.env[CHECK_RUN_ENV];
    try {
      const cmd = "echo $$ > pid.tmp; mv pid.tmp pid; while [ ! -f go ]; do sleep 0.05; done";
      const round = runReviewChecks([{ name: "mark", cmd }], { cwd: dir, timeoutMs: 30_000 });
      const pidFile = join(dir, "pid");
      for (let i = 0; i < 400 && !existsSync(pidFile); i++) await Bun.sleep(50);
      const origin = readEnvOrigin(Number(readFileSync(pidFile, "utf8")));
      writeFileSync(join(dir, "go"), "");
      expect((await round)[0]?.ok).toBe(true);
      expect(origin).toBe("check");
    } finally {
      if (inherited !== undefined) process.env[CHECK_RUN_ENV] = inherited;
      // Ends the command if the test failed before releasing it.
      if (existsSync(dir)) writeFileSync(join(dir, "go"), "");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
