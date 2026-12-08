/**
 * A card whose text asks for a visual proof (screenshot, video) leaves the Mac
 * for the cloud even without the Mac bridge: a Cloud Claude session runs
 * headless Chromium itself (measured on a real card fixed on Cloud Claude).
 * It goes only to the cloud, never to a paired node. A card that really needs
 * the Mac declares os:macos and stays here.
 *
 * @covers KANBAN-132
 */
import { describe, it, expect } from "bun:test";
import { overflowEligible } from "./dispatch-overflow";
import { CLOUD, CARD, LOCAL, PC, harness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

const VISUAL = "Apri la pagina in Playwright headless e allega screenshot e video .webm"; // allow-italian: a card's own words

describe("overflow: una card con prova visiva va al cloud", () => {
  it("is eligible without any bridge", () => {
    expect(overflowEligible({ machineId: null, text: "Ritocco UI", description: VISUAL }, {}, "mac", undefined)).toBe(true);
  });

  it("a declared os:macos still keeps it off the cloud", async () => {
    const h = harness();
    h.seed(CARD);
    h.db.run(`UPDATE tasks SET description = ?, requires = ? WHERE id = ?`, [VISUAL, JSON.stringify(["os:macos"]), CARD]);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).not.toBe(CLOUD);
  });

  it("Cloud online: the card goes to the cloud", async () => {
    const h = harness();
    h.seed(CARD);
    h.db.run(`UPDATE tasks SET description = ? WHERE id = ?`, [VISUAL, CARD]);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(CLOUD);
  });

  it("Cloud offline and the PC online: it stays on the Mac, not on the node", async () => {
    const h = harness({ cloudOnline: false });
    h.seed(CARD);
    h.db.run(`UPDATE tasks SET description = ? WHERE id = ?`, [VISUAL, CARD]);
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).not.toBe(PC);
    expect([null, LOCAL]).toContain(h.task(CARD).machineId);
  });
});
