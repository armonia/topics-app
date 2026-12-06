/**
 * A sleeping node whose last wake failed is not offered as an overflow seat
 * until it answers again (card d1b880e2).
 * @covers KANBAN-76
 */
import { describe, expect, it } from "bun:test";
import { harness, CARD, PC, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { wakeBreaker } from "./wake-breaker";

describe("overflow: nodo addormentato con sveglia fallita", () => {
  it("non viene scelto finché non risponde, poi si può riscegliere", async () => {
    const h = harness({ cloudCredit: false, pcOnline: false, pcWakeable: true });
    try {
      wakeBreaker.failure(PC);
      h.seed(CARD);
      await settleTwoRounds(h);
      expect(h.task(CARD).machineId).toBeNull();
      wakeBreaker.success(PC);
      await h.tick();
      expect(h.task(CARD).machineId).toBe(PC);
    } finally { wakeBreaker.success(PC); }
  });
});
