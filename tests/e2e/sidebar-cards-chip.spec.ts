/**
 * THE CHILDREN OF A CHAT LIVE IN ITS ROW (17/12).
 *
 * Asked: "could the number of cards go not under the tab but right inside
 * the tab, as if it were a sub-agent?". The count of the
 * open cards a chat opened used to be a row of its own under the chat. Now the
 * chat is one row: its sub-agents and its cards are counted in two chips of
 * the same kind beside the name, and the chat opens and closes all its
 * children together (the chevron, or either chip).
 *
 * And, same row, same night: a chat with children keeps the corner radius of
 * its edge open or closed, the passage is smooth with no jump, and closed the
 * children are gone, only their counts left in the chips.
 *
 * Real pieces: the board door (cards born with the chat as opener), the move
 * route that nests one chat under another (a sub-agent row), the sidebar.
 *
 * @covers LAYOUT-43 @covers CTXMENU-02
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { askPersonOnCard, createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { goToApp } from "./helpers";
import { videoAt } from "./video-evidence";
import { waitForLayoutSettled } from "./helpers/layout";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { MOTION } from "../../client/src/lib/motion";

hermetic(test);
const VIEWPORT = { width: 1440, height: 900 };
// The clip of the opening and the closing is part of the evidence the card asks for.
// The motion IS the thing under test here: the suite turns it off by default
// (playwright.config.ts), this spec turns it back on, like sidebar-motion.
test.use({ viewport: VIEWPORT, video: videoAt("on", VIEWPORT), contextOptions: { reducedMotion: "no-preference" } });
test.describe.configure({ timeout: 90_000 });

const STAMP = Date.now();
const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-sidebar-cards-chip-${STAMP}`;

/** A picture of the sidebar once nothing in it moves (the drawer, the fold). */
async function shot(page: Page, name: string) {
  // The pointer off every control, so no tooltip covers the row.
  await page.mouse.move(150, page.viewportSize()!.height - 200);
  await waitForLayoutSettled(page, '[aria-label="Topics sidebar"]');
  await page.screenshot({ path: test.info().outputPath(name) });
}

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });

interface Frame { radius: string; height: number; at: number }

/** Two frames further apart than this are not one after the other: the machine drew none in between, and the fold went on. */
const NEXT_FRAME_MS = 40;

/**
 * Presses the row's chevron and reads, once per frame for half a second, the
 * row's corner radius and the height of the row with its children: what a
 * person sees while the children unroll or roll back.
 */
async function toggleAndSample(parentRow: Locator): Promise<Frame[]> {
  return parentRow.evaluate(async (el) => {
    const group = el.parentElement!;
    const frames: { radius: string; height: number; at: number }[] = [];
    const read = () => frames.push({ radius: getComputedStyle(el).borderRadius, height: group.getBoundingClientRect().height, at: performance.now() });
    read();
    (el.querySelector('[data-testid="subagents-accordion"]') as HTMLElement).click();
    const end = performance.now() + 500;
    while (performance.now() < end) {
      await new Promise((r) => requestAnimationFrame(r));
      read();
    }
    return frames;
  });
}

/** The heights pass through the way between the two ends, never one step for all of it. */
function expectSmooth(frames: Frame[], label: string) {
  const first = frames[0].height;
  const last = frames[frames.length - 1].height;
  const span = Math.abs(last - first);
  expect(span, `${label}: the group changes height`).toBeGreaterThan(40);
  const between = new Set(frames.map((f) => Math.round(f.height)).filter((h) => h > Math.min(first, last) + 1 && h < Math.max(first, last) - 1));
  const drawn = JSON.stringify(frames.map((f) => [Math.round(f.at - frames[0].at), Math.round(f.height)]));
  // At a normal pace the fold is some fourteen frames and three must be on the way; a machine that draws few owes fewer, never none.
  const during = frames.filter((f) => f.at - frames[0].at <= MOTION.base).length;
  expect(between.size, `${label}: frames between the two heights ${drawn}`).toBeGreaterThanOrEqual(Math.min(3, Math.max(1, Math.floor(during / 3))));
  let biggest = 0;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].at - frames[i - 1].at <= NEXT_FRAME_MS) biggest = Math.max(biggest, Math.abs(frames[i].height - frames[i - 1].height));
  }
  expect(biggest, `${label}: no frame jumps more than half the way ${drawn}`).toBeLessThan(span / 2);
  // The direction never turns back.
  const sign = Math.sign(last - first);
  for (let i = 1; i < frames.length; i++) expect(sign * (frames[i].height - frames[i - 1].height), `${label}: monotonic`).toBeGreaterThanOrEqual(-0.5);
}

test("a chat with two cards and a sub-agent is one row, its children counted in one capsule, open and closed smoothly", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-43" });
  mkdirSync(PROJECT_PATH, { recursive: true });
  const projectId = boardIdFor(PROJECT_PATH);
  const parent = await createTopic(request, `E2E madre card ${STAMP}`);
  const child = await createTopic(request, `E2E figlia card ${STAMP}`);
  const cardIds: string[] = [];
  try {
    await resetPaneStore(request, [parent.id, child.id]);
    const moved = await request.post(`${E2E_BASE}/api/topics/${child.id}/move`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { parent: parent.id } });
    expect(moved.ok(), await moved.text()).toBe(true);
    for (const text of ["E2E card uno", "E2E card due"]) {
      await ensureBoardProject(request, projectId);
      const res = await request.post(`${E2E_BASE}/api/boards/${projectId}/tasks`, {
        data: { text: `${text} ${STAMP}`, status: "review", originTopicId: parent.id },
      });
      expect(res.status(), await res.text()).toBe(201);
      const { id } = (await res.json()) as { id: string };
      cardIds.push(id);
      // In review it waits for the person, and colours the count, only with a question that is theirs (`whyNotPerson`).
      await askPersonOnCard(request, projectId, id, `Va bene il disegno della ${text.slice(4)}?`);
    }

    // A column with room for both counts beside a long name: narrow, the second one is in the tooltip of the first.
    await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth: 380 })));
    await goToApp(page);
    await page.keyboard.press("Escape");
    const parentRow = row(page, parent.name);
    const childRow = row(page, child.name);
    const cardRows = page.getByTestId("topic-card-row");
    await expect(parentRow).toBeVisible({ timeout: 15_000 });

    // CLOSED: one row; the children are gone, only their counts are left.
    const cardsChip = parentRow.getByTestId("topic-cards-chip");
    const agentsChip = parentRow.getByTestId("subagents-chip");
    await expect(cardsChip, "the cards' count is not in the chat's row").toBeVisible({ timeout: 15_000 });
    await expect(agentsChip, "the sub-agents' count is not in the chat's row").toBeVisible();
    await expect(cardsChip.locator("[data-count]")).toHaveAttribute("data-count", "2");
    await expect(cardsChip).toContainText("2");
    await expect(agentsChip.locator("[data-count]")).toHaveAttribute("data-count", "1");
    await expect(agentsChip).toContainText("1");
    await expect(cardsChip).toHaveAttribute("aria-expanded", "false");
    await expect(childRow, "closed, the sub-agent row is hidden").toHaveCount(0);
    await expect(cardRows, "closed, no card row").toHaveCount(0);
    await expect(page.getByTestId("topic-cards-nest")).toHaveCount(0);
    await expect(page.getByTestId("topic-cards-toggle")).toHaveCount(0);
    // The two counts are segments of one capsule: same height, same type, same corner; the one that waits has the colour.
    const shape = (l: Locator) => l.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { h: el.getBoundingClientRect().height, radius: cs.borderRadius, font: cs.fontSize, bg: cs.backgroundColor, capsule: el.parentElement!.getAttribute("data-testid") };
    });
    // Read again when they differ: the row may turn from unread to read between the two.
    await expect(async () => expect(await shape(agentsChip)).toEqual(await shape(cardsChip))).toPass({ timeout: 5_000 });
    expect((await shape(cardsChip)).capsule).toBe("row-counts");
    await expect(cardsChip).toHaveAttribute("data-urgent", "true");
    // Both in the chat's row, on the line of its name, right of it.
    const name = parentRow.locator('[data-row-name="chat"]');
    const [rowBox, nameBox] = await Promise.all([parentRow.boundingBox(), name.boundingBox()]);
    for (const chip of [agentsChip, cardsChip]) {
      const box = (await chip.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(rowBox!.y);
      expect(box.y + box.height).toBeLessThanOrEqual(rowBox!.y + rowBox!.height);
      expect(box.x).toBeGreaterThan(nameBox!.x);
    }
    const closedRadius = await parentRow.evaluate((el) => getComputedStyle(el).borderRadius);
    expect(closedRadius).not.toBe("0px");
    await shot(page, "after-1440.png");

    // OPENING: the children unroll, the row keeps its corners, no jump.
    const opening = await toggleAndSample(parentRow);
    expectSmooth(opening, "opening");
    for (const f of opening) expect(f.radius, "the corner of the row while it opens").toBe(closedRadius);
    await expect(childRow).toBeVisible();
    await expect(cardRows).toHaveCount(2);
    await expect(cardsChip).toHaveAttribute("aria-expanded", "true");
    await expect(agentsChip).toHaveAttribute("aria-expanded", "true");
    expect(await parentRow.evaluate((el) => getComputedStyle(el).borderRadius), "same corner open and closed").toBe(closedRadius);
    await shot(page, "after-1440-open.png");

    // CLOSING: they roll back, same corners, no jump, and leave the tree.
    const closing = await toggleAndSample(parentRow);
    expectSmooth(closing, "closing");
    for (const f of closing) expect(f.radius, "the corner of the row while it closes").toBe(closedRadius);
    await expect(childRow).toHaveCount(0);
    await expect(cardRows).toHaveCount(0);
    await expect(agentsChip.locator("[data-count]")).toHaveAttribute("data-count", "1");
    await expect(cardsChip.locator("[data-count]")).toHaveAttribute("data-count", "2");

    // The cards chip opens the cards: from the keyboard, Enter is the pill's and not the row's (LAYOUT-46).
    await cardsChip.press("Enter");
    await expect(cardsChip).toHaveAttribute("aria-expanded", "true");
    await expect(cardRows).toHaveCount(2);
    // A card row answers the right-click with its own verbs, and a verb is not a press on the row.
    await cardRows.first().click({ button: "right" });
    const verbs = page.getByTestId("object-menu");
    await expect(verbs.getByRole("menuitem")).toHaveCount(2);
    await page.getByTestId("object-menu-copy-link").click();
    await expect(verbs).toHaveCount(0);
    await expect(page.getByTestId("task-detail-drawer"), "copying the link opened the card").toHaveCount(0);
    await cardsChip.press("Enter");
    await expect(cardRows).toHaveCount(0);

    // On a phone the sidebar is a drawer, opened from the corner.
    await page.setViewportSize({ width: 375, height: 812 });
    const drawer = page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first();
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await drawer.click();
    await expect(parentRow).toBeVisible({ timeout: 10_000 });
    await expect(cardsChip).toBeVisible();
    await expect(cardsChip, "the first count says them all").toHaveAttribute("title", /1 sotto-agente/);
    await expect(childRow).toHaveCount(0);
    await shot(page, "after-375.png");
    await cardsChip.press("Enter");
    await expect(cardRows).toHaveCount(2);
    await expect(childRow).toBeVisible();
    await shot(page, "after-375-open.png");
  } finally {
    for (const id of cardIds) await deleteTask(request, projectId, id).catch(() => {});
    await deleteTopic(request, child.id).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
    removeTmpDir(PROJECT_PATH);
    const video = page.video();
    await page.close();
    // A machine that records no video has no file: that must not cover what the test found.
    const film = await video?.path();
    if (film && existsSync(film)) copyFileSync(film, test.info().outputPath("open-close.webm"));
  }
});
