/**
 * What sits at the two ends of a sidebar row, measured in the live DOM (card 417e8c5e).
 *
 * @covers LAYOUT-USAB-08
 * @covers LAYOUT-45
 * @covers RUNTIME-20
 */
import { expect, test } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, openBaselineChats, resetPaneStore, seedTopicIntoSidebar } from "./helpers/api-fixtures";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { E2E_BASE } from "./helpers/test-server";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

for (const view of [
  { name: "1440", width: 1440, height: 900, touch: false },
  { name: "375", width: 375, height: 812, touch: false },
  { name: "375 touch", width: 375, height: 812, touch: true },
]) {
  test(`the end of a row is on the middle of the row, and of the name where there are two lines (${view.name})`, async ({ browser, request }) => {
    await openBaselineChats(request);
    // One chat with a preview line (two lines) beside the ones with none.
    const two = await createTopic(request, "Preventivo cucina");
    await request.post(`${E2E_BASE}/api/topics/${two.id}/system-message`, { data: { content: "Il falegname conferma per lunedì" } });
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch });
    const page = await context.newPage();
    try {
      await seedTopicIntoSidebar(request, two.id);
      await goToApp(page);
      await expect(page.locator(`[data-order-id="${two.id}"] .row-end`)).toBeVisible();
      await expect(async () => {
        const offsets = await page.locator(".row-card .row-end").evaluateAll((ends) =>
          ends
            .filter((t) => t.getBoundingClientRect().height > 0 && t.closest(".row-card")!.querySelector('[data-row-name="chat"]'))
            .map((t) => {
              const row = t.closest(".row-card")!.getBoundingClientRect();
              const end = t.getBoundingClientRect();
              // Two lines: beside the name, the second one has the whole width under it (LAYOUT-51).
              const line = t.closest(".row-card")!.querySelector(".row-second") ? t.closest(".row-card")!.querySelector("[data-row-name]")!.getBoundingClientRect() : row;
              return Math.max(0, Math.abs(end.top + end.height / 2 - (line.top + line.height / 2)) - (line === row ? 0 : 0.5));
            }),
        );
        expect(offsets.length).toBeGreaterThan(1);
        expect(Math.max(...offsets), JSON.stringify(offsets)).toBeLessThan(0.6);
      }).toPass({ timeout: 10_000 });
      await page.screenshot({ path: test.info().outputPath("end-on-the-middle.png") });
    } finally {
      await context.close();
      await deleteTopic(request, two.id);
    }
  });
}

test("a waiting parent says it at its end, and its arrow is an arrow like the others, light and dark", async ({ page, request }) => {
  const parent = await createTopic(request, "Viaggio d'estate");
  const child = await createTopic(request, "Prenotare i voli");
  try {
    await resetPaneStore(request, [parent.id, child.id]);
    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await goToApp(page);
    const row = (name: string) => page.getByRole("treeitem", { name, exact: true });
    const arrow = row(parent.name).getByTestId("subagents-accordion");
    // The interface's own request: a simulated drag does not land under WebKit on Linux, and has its own spec.
    const moved = await request.post(`${E2E_BASE}/api/topics/${child.id}/move`, { data: { parent: parent.id }, headers: { "X-Topics-Action-Origin": "interface" } });
    expect(moved.ok(), await moved.text()).toBe(true);
    await expect(arrow).toBeVisible({ timeout: 10_000 });
    const ink = (el: Element) => getComputedStyle(el).color;
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      // Staged at each try: the real server knows of no wait and takes a staged one back.
      await expect(async () => {
        for (const t of [child, parent]) await stageAttention(ws, attentionUpdated(`topic:${t.id}`, { state: "needs-you" }));
        await expect(row(parent.name)).toHaveAttribute("data-row-state", "needs-you", { timeout: 1_000 });
        await expect(row(parent.name).locator(".row-end")).toHaveAttribute("data-fill", "needs-you", { timeout: 1_000 });
        const quiet = await page.evaluate(() => { const el = document.createElement("span"); el.style.color = "var(--text-secondary)"; document.querySelector('.row-end[data-fill="needs-you"]')!.closest(".row-card")!.append(el); const c = getComputedStyle(el).color; el.remove(); return c; });
        expect(await arrow.evaluate(ink), `${theme}: the state is at the end of the row, never in its arrow`).toBe(quiet);
        await page.screenshot({ path: test.info().outputPath(`waiting-parent-${theme}.png`) });
      }).toPass({ timeout: 15_000 });
    }
  } finally {
    await deleteTopic(request, child.id);
    await deleteTopic(request, parent.id);
  }
});

test("a chat moved between the reading of the list and the opening of the socket is nested without a reload", async ({ page, request }) => {
  const parent = await createTopic(request, "Trasloco");
  const child = await createTopic(request, "Chiamare la ditta");
  try {
    await resetPaneStore(request, [parent.id, child.id]);
    // The list is read, the chat moves, and only then the socket opens: neither carries the move.
    const listRead = page.waitForResponse((r) => r.request().method() === "GET" && r.url().endsWith("/api/topics"));
    let moved = 0;
    await page.routeWebSocket(/\/ws(?:\?|$)/, async (ws) => {
      await (await listRead).finished();
      const res = await request.post(`${E2E_BASE}/api/topics/${child.id}/move`, { data: { parent: parent.id }, headers: { "X-Topics-Action-Origin": "interface" } });
      moved = res.status();
      ws.connectToServer();
    });
    await goToApp(page);
    await expect.poll(() => moved, { message: "the move, made before the socket opened" }).toBe(200);
    await expect(page.getByRole("treeitem", { name: parent.name, exact: true }).getByTestId("subagents-accordion")).toBeVisible({ timeout: 10_000 });
  } finally {
    await deleteTopic(request, child.id);
    await deleteTopic(request, parent.id);
  }
});
