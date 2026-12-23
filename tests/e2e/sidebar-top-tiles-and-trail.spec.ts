/**
 * Sidebar top tiles and row trail, measured in the live DOM (card 417e8c5e).
 *
 * @covers LAYOUT-USAB-05
 * @covers LAYOUT-USAB-08
 * @covers LAYOUT-USAB-09
 */
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, openBaselineChats, seedTopicIntoSidebar } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { attentionUpdated, stageAttention } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test("the Agents tile is always in the nav row, even with no agents", async ({ page }) => {
  await goToApp(page);
  const tile = page.getByTestId("sidebar-agents");
  await expect(tile).toBeVisible();
  const box = await tile.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(40);
});

for (const view of [
  { name: "1440", width: 1440, height: 900, touch: false },
  { name: "375", width: 375, height: 812, touch: false },
  { name: "375 touch", width: 375, height: 812, touch: true },
]) {
  test(`a row's time rides the title line, not the middle of the block (${view.name})`, async ({ browser, request }) => {
    await openBaselineChats(request);
    // One chat with a preview line (two lines) beside the ones with none.
    const two = await createTopic(request, `Trail two lines ${view.name}`);
    await request.post(`${E2E_BASE}/api/topics/${two.id}/system-message`, { data: { content: "A preview line" } });
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch });
    const page = await context.newPage();
    try {
      await seedTopicIntoSidebar(request, two.id);
      await goToApp(page);
      await expect(page.locator(`[data-order-id="${two.id}"] [data-testid="topic-row-trail"]`)).toBeVisible();
      await expect(async () => {
        const offsets = await page.getByTestId("topic-row-trail").evaluateAll((trails) =>
          trails
            .filter((t) => t.getBoundingClientRect().height > 0)
            .map((t) => {
              const name = t.parentElement!.querySelector("[data-row-name]")!.getBoundingClientRect();
              const trail = t.getBoundingClientRect();
              return Math.abs(trail.top + trail.height / 2 - (name.top + name.height / 2));
            }),
        );
        expect(offsets.length).toBeGreaterThan(1);
        expect(Math.max(...offsets), JSON.stringify(offsets)).toBeLessThanOrEqual(1);
      }).toPass({ timeout: 10_000 });
    } finally {
      await context.close();
      await deleteTopic(request, two.id);
    }
  });
}

test("a sub-topic sits under its parent, indented", async ({ page, request }) => {
  const parent = await createTopic(request, "Nesting parent");
  const child = await createTopic(request, "Nesting child", { parentId: parent.id });
  try {
    await goToApp(page);
    // The row card is what steps in: the names can line up, the parent has a glyph.
    const rows = page.locator('.row-card[role="treeitem"]');
    const parentRow = rows.filter({ hasText: "Nesting parent" });
    const childRow = rows.filter({ hasText: "Nesting child" });
    // Closed by default, like every child accordion (SUBAGENT-21): the row says
    // how many it holds, and opening it shows the sub-topic.
    await expect(parentRow.getByTestId("subagents-chip")).toContainText("1");
    const chevron = parentRow.getByTestId("subagents-accordion");
    if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
    await expect(childRow).toBeVisible();
    const p = await parentRow.boundingBox();
    const c = await childRow.boundingBox();
    expect(c!.y).toBeGreaterThan(p!.y);
    expect(c!.x).toBeGreaterThan(p!.x);
    await test.info().attach("sub-topic", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await deleteTopic(request, child.id);
    await deleteTopic(request, parent.id);
  }
});

// @covers LAYOUT-USAB-09
test("a closed parent wears the most urgent state of its children", async ({ page, request }) => {
  const parent = await createTopic(request, "Summer trip");
  const kids: Awaited<ReturnType<typeof createTopic>>[] = [];
  for (const name of ["Book the flights", "Find a hotel", "Rent a car"]) {
    kids.push(await createTopic(request, name, { parentId: parent.id }));
  }
  const [unread, working, waiting] = kids;
  try {
    const ws = await interceptWebSocket(page, /\/ws(?:\?|$)/);
    await goToApp(page);
    const row = page.locator('.row-card[role="treeitem"]').filter({ hasText: "Summer trip" });
    await expect(row).toHaveAttribute("aria-expanded", "false");
    await expect(row.getByTestId("subagents-chip")).toContainText(/3 (sub-topics|sotto-argomenti)/);
    const shot = async (name: string) => {
      // Widest first: below 768 the column folds into a drawer.
      for (const width of [3440, 1440, 768, 375]) {
        await page.setViewportSize({ width, height: 800 });
        // A file, not an in-memory attachment: CI uploads the files of the run.
        // Below 768 the column is a drawer: slide it in to photograph the row.
        if (width < 768) {
          await page.locator('[aria-label="Toggle sidebar"]').first().click();
          // Fully slid in, not merely entering the viewport.
          await expect.poll(async () => (await row.boundingBox())?.x ?? -1).toBeGreaterThanOrEqual(0);
        }
        await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`) });
      }
      await page.setViewportSize({ width: 1440, height: 800 });
    };
    await shot("folded-quiet");

    await stageAttention(ws, attentionUpdated(`topic:${unread.id}`, { state: "finished" }));
    await expect(row).toHaveAttribute("data-attention", "done");
    await stageAttention(ws, attentionUpdated(`topic:${working.id}`, { state: "working" }));
    await expect(row.locator("[data-loader-state]")).toBeVisible();
    await stageAttention(ws, attentionUpdated(`topic:${waiting.id}`, { state: "needs-you" }));
    await expect(row).toHaveAttribute("data-attention", "needs-you");
    await shot("folded-three-states");
  } finally {
    for (const t of [...kids, parent]) await deleteTopic(request, t.id);
  }
});
