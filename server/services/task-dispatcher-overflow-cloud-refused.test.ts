/**
 * The overflow gate on a repository the cloud refuses: it discards the cloud only when every
 * account is refused, and then says so in the log (accounts and expiry) and on the card's chip.
 * @covers KANBAN-76
 */
import { describe, expect, it } from "bun:test";
import { cloudRefusalHoldOf } from "./dispatch-block-signal";
import { CARD, CLOUD, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

const UNTIL = Date.UTC(2026, 9, 30, 16, 0, 0);

describe("overflow: the cloud refuses the project's repository", () => {
  it("no refusal answered (some account can clone): the card goes to the cloud, no line", async () => {
    const h = harness({ pcOnline: false, cloudQuota: "ok", cloudRefusal: () => null });
    h.seed(CARD);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(CLOUD);
    expect(h.logs.some((l) => l.includes("cloud skipped"))).toBe(false);
    expect(cloudRefusalHoldOf(CARD)).toBeNull();
  });

  it("every account refused: the cloud is discarded, one log line with accounts and expiry, the chip's brake", async () => {
    const h = harness({
      pcOnline: false, cloudQuota: "ok",
      cloudRefusal: () => ({ repo: "acme/alpha", accounts: [{ account: "auto-1", untilMs: UNTIL }, { account: "auto-4", untilMs: UNTIL + 60_000 }] }),
    });
    h.seed(CARD);
    await settleTwoRounds(h);
    await h.tick();
    expect(h.task(CARD).machineId).toBeNull();
    expect(h.created).toEqual([]);
    const lines = h.logs.filter((l) => l.includes("cloud skipped"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("auto-1 until 2026-10-30T16:00:00.000Z");
    expect(lines[0]).toContain("auto-4 until 2026-10-30T16:01:00.000Z");
    expect(cloudRefusalHoldOf(CARD)).toEqual({ repo: "acme/alpha", until: new Date(UNTIL).toISOString() });
  });
});
