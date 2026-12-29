/**
 * The wait after a chat route's 409 `stream_in_flight`.
 * @covers CHAT-MUTE-01
 */
import { describe, expect, test } from "bun:test";
import { waitBusyRefusal } from "./busy-retry";

const elapsed = async (run: Promise<void>) => {
  const from = Date.now();
  await run;
  return Date.now() - from;
};

describe("waitBusyRefusal", () => {
  test("a chat that reads free while the route says busy is not asked again before the wait is over", async () => {
    expect(await elapsed(waitBusyRefusal(() => false, 5, 150))).toBeGreaterThanOrEqual(140);
  });

  test("a chat seen busy and then free is asked at once", async () => {
    let looks = 3;
    expect(await elapsed(waitBusyRefusal(() => looks-- > 0, 5, 60_000))).toBeLessThan(5_000);
  });
});
