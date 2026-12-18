/**
 * MEM-01 (openspec contesto-e-memoria, T2): System > Memories shows each
 * store's role and the handoffs between sessions. A handoff addressed to a
 * card waits, visible; after the session running that card starts a turn it is
 * shown delivered with the time. That ONLY the session of the card receives it
 * (six sessions, one repository) is the server's rule, proven by
 * `server/memory/handoff.test.ts` through the same routes this page reads.
 *
 * @covers CTX-MEM-01
 * @covers CTX-MEM-02
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const agent = (id: string, name: string) => ({ id, name, job: "Role", workspace: `/tmp/${id}`, persona: { "IDENTITY.md": `# ${name}`, "SOUL.md": "" }, accounts: [], chats: [], jobs: [], model: { engine: null, perChannel: {} } });

const STORES = [
  { id: "agent:main", kind: "agent", ownerAgentId: "main", role: "source", path: "/tmp/m", index: { lines: 3, chars: 400, overLimit: false }, cards: [{ file: "a.md", name: "a", description: "d", type: "feedback" }], receivedBy: ["main"], readableBy: [] },
  { id: "project:demo", kind: "project", ownerAgentId: null, role: "reader", path: "/tmp/p", index: { lines: 2, chars: 200, overLimit: false }, cards: [{ file: "b.md", name: "b", description: "d", type: "project" }], receivedBy: ["main"], readableBy: [] },
];

const CARD = "card-c0ffee";

async function openMemory(page: Page, handoff: { deliveredAt: string | null; deliveredTo: string | null }) {
  await page.route("**/api/agent-config", (r) => r.fulfill(json({ health: { ok: true, text: "ok" }, routes: [], issues: [], agents: [agent("main", "Alpha")] })));
  await page.route("**/api/agent-config/persona**", (r) => r.fulfill(json({ layers: [] })));
  await page.route("**/api/agent-channels**", (r) => r.fulfill(json({ titles: {}, days: 7, rows: [], turns: [] })));
  await page.route("**/api/hub/**", (r) => r.fulfill({ status: 404, body: "" }));
  await page.route("**/api/system/agents-health*", (r) => r.fulfill(json({ problems: [], count: 0, types: [] })));
  await page.route("**/api/memory-stores", (r) => r.fulfill(json({ stores: STORES, problems: [], outside: [] })));
  await page.route("**/api/handoffs", (r) => r.fulfill(json({ handoffs: [{ id: "h1", fromSession: "s-old", toSession: null, toCard: CARD, body: "continue from step 3", createdAt: "2026-12-02T10:00:00.000Z", ...handoff }] })));
  await goToApp(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "system-page" } })));
  await expect(page.getByTestId("system-pane")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId("system-nav-memory").click();
}

test("un passaggio di consegne che va alla sessione giusta (MEM-01)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openMemory(page, { deliveredAt: null, deliveredTo: null });
  await expect(page.locator('[data-testid="memory-store"][data-store="agent:main"] [data-testid="memory-store-role"]')).toHaveText(/source|fonte/);
  await expect(page.locator('[data-testid="memory-store"][data-store="project:demo"] [data-testid="memory-store-role"]')).toHaveText(/reader|lettore/);
  const row = page.getByTestId("memory-handoff");
  await expect(row).toHaveAttribute("data-delivered", "false");
  await expect(row).toContainText(CARD);

  // The session running the card starts its turn: the same list, read again, shows the delivery.
  await page.unroute("**/api/handoffs");
  await page.route("**/api/handoffs", (r) => r.fulfill(json({ handoffs: [{ id: "h1", fromSession: "s-old", toSession: null, toCard: CARD, body: "continue from step 3", createdAt: "2026-12-02T10:00:00.000Z", deliveredAt: "2026-12-02T10:05:00.000Z", deliveredTo: "s6" }] })));
  await page.reload();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "system-page" } })));
  await page.getByTestId("system-nav-memory").click();
  await expect(page.getByTestId("memory-handoff")).toHaveAttribute("data-delivered", "true");
  await expect(page.getByTestId("memory-handoff")).toContainText("s6");
});

test("System > Memories at four widths (visual proof)", async ({ page }, info) => {
  await openMemory(page, { deliveredAt: null, deliveredTo: null });
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByTestId("memory-handoff")).toBeVisible();
    await page.screenshot({ path: info.outputPath(`memory-${width}.jpg`), type: "jpeg", quality: 80 });
  }
});
