/**
 * A card pinned to a machine that lacks what it declared it needs leaves it
 * (the cloud box is Linux with no tools), instead of starting there.
 * @covers MACHINE-20
 */
import { describe, expect, it } from "bun:test";
import { harness, CARD, CLOUD } from "./task-dispatcher-overflow.harness";

describe("overflow: pinned card whose requires the machine lacks", () => {
  it("never starts on the cloud box when it needs macOS", async () => {
    const h = harness({ cloudCredit: true, pcOnline: false, localCaps: { os: "macos", tools: [], secrets: [] } });
    h.seed(CARD, { machineId: CLOUD });
    h.db.run("UPDATE tasks SET requires = ? WHERE id = ?", [JSON.stringify(["os:macos"]), CARD]);
    await h.tick();
    await h.tick();
    expect(h.created.length).toBe(0);
    expect(h.task(CARD).machineId).not.toBe(CLOUD);
  });
});
