/**
 * The self-check round seen from outside, the same against Bun and the Rust
 * server: a server with no window open reads its board by itself and calls the
 * dead man's switch, and on the bench it changes no card. The first round's
 * delay is brought in with `TOPICS_TEST_BOOT_TIMER_MS`; `golden/self-check.json`
 * is recorded from Bun.
 *
 * @covers CHECK-01, CHECK-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { startTarget, type Target } from "./target";
import { answer, openGolden } from "./runner";
import type { Case } from "./cases";

/** Long enough to set the switch before the first round, short enough for a test. */
const FIRST_ROUND_MS = "8000";

describe("self-check round", () => {
  const golden = openGolden(join(import.meta.dir, "golden", "self-check.json"));
  let target: Target;
  let pings = 0;
  const listener = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { pings++; return new Response("ok"); } });

  const check = async (c: Case) => golden.check(`${c.method} ${c.name}`, await answer(target, "/unused", c), c.match);

  beforeAll(async () => {
    target = await startTarget({ env: { TOPICS_TEST_BOOT_TIMER_MS: FIRST_ROUND_MS } });
  }, 120_000);

  afterAll(async () => {
    await target?.stop();
    listener.stop(true);
    golden.save();
  }, 60_000);

  test("the round runs on its own, calls the switch and leaves the cards alone", async () => {
    await check({ name: "before the first round", method: "GET", path: "/api/topics-check", match: "value" });
    const topicsCheck = JSON.stringify({ deadManUrl: `http://127.0.0.1:${listener.port}/alive` });
    const set = await fetch(`${target.base}/api/app-settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ topicsCheck }) });
    expect(set.status).toBe(200);

    const deadline = Date.now() + 30_000;
    while (pings === 0 && Date.now() < deadline) await Bun.sleep(100);
    expect(pings, target.log().slice(-4000)).toBe(1);

    await check({ name: "after the first round", method: "GET", path: "/api/topics-check", match: "value" });
  }, 60_000);
});
