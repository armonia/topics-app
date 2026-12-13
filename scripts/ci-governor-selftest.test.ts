/**
 * @covers GATE-27
 * The node governor is Python with its own --selftest (hysteresis on the load cap, urgent pn- jobs untouched).
 * This wrapper makes the spec-coverage gate see it and keeps it in the unit suite.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("ci-governor --selftest passes", () => {
  const r = Bun.spawnSync(["python3", join(import.meta.dir, "../deploy/permanent-node/ci-governor.py"), "--selftest"]);
  expect(r.stdout.toString()).toContain("selftest ok");
  expect(r.exitCode).toBe(0);
}, 60_000);
