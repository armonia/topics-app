/**
 * AN EMPTY NEW TAB CLOSES, whichever way it is asked, and stays closed: after a
 * reload, once the short memory of the close is over, and in the other window.
 * Inside a project and out of one, on a desktop and on a phone.
 *
 * And inside a project one is enough: the «+» goes to the one that is there,
 * unless something is written in it.
 *
 * The regression it holds: the column's circle on a tab of a project counted
 * down and closed nothing, because the close it called knows the app's own rows
 * alone.
 *
 * @covers NEWTAB-ARC-07
 * @covers LAYOUT-46
 */
import { mkdirSync } from "node:fs";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { projectPanesKey } from "../../shared/project-keys";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { longPress } from "./helpers/long-press";
import { openPhoneColumn } from "./helpers/phone-column";
import { bringTabForward } from "./helpers/tab-front";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);
test.use({ locale: "it-IT" });
test.describe.configure({ timeout: 120_000 });

let root = "";
let project = "";
let inner = "";
let free = "";
let turn = 0;
/** New for every test: a closed page's id stays marked for a while. */
let kept = "";
let closing = "";

test.beforeAll(async ({ request }) => {
  root = canonicalTmpDir("e2e-newtab-closes");
  project = `${root}/orto`;
  mkdirSync(project, { recursive: true });
  inner = (await createTopic(request, "Semine di marzo", { projectPath: project })).id;
  free = (await createTopic(request, "Lista della spesa")).id;
});
test.afterAll(async ({ request }) => {
  for (const id of [inner, free]) if (id) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(root);
});
test.beforeEach(() => {
  turn += 1;
  kept = `browser:newtab-kept-${Date.now()}-${turn}`;
  closing = `browser:newtab-closing-${Date.now()}-${turn}`;
});

const blank = (id: string) => ({ id, type: "browser", title: "" });

/** The project with two empty new tabs, behind a free chat or in front. */
async function seedInside(request: APIRequestContext): Promise<void> {
  await resetPaneStore(request, [free]);
  await resetProjectPanes(request, project);
  await seedProjectInnerPanes(request, project, [blank(kept), blank(closing)], [inner]);
  await seedProjectPane(request, project);
}

/** Two empty new tabs in the app's own row, beside a chat. */
async function seedOutside(request: APIRequestContext): Promise<void> {
  await resetPaneStore(request, [free]);
  await seedPaneStore(request, () => ({
    panes: {
      [free]: { id: free, type: "chat", topicId: free, title: "Lista della spesa" },
      [kept]: blank(kept),
      [closing]: blank(closing),
    },
    groups: { "group:default": { id: "group:default", paneIds: [free, kept, closing], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }));
}

const row = (page: Page, id: string) => page.locator(`[aria-label="Topics sidebar"] [data-row-exit="${id}"].row-card`);
const tab = (page: Page, id: string) => page.locator(`[role="tab"][data-pane-id="${id}"]`);

async function open(page: Page, phone = false): Promise<void> {
  await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ ...JSON.parse(localStorage.getItem("app-settings") ?? "{}"), sidebarWidth: 288, tabsPosition: "both", language: "it" })));
  await goToApp(page);
  if (phone) await openPhoneColumn(page);
}
async function unfold(page: Page): Promise<void> {
  const arrow = page.getByTestId("project-chevron-orto");
  await expect(async () => {
    if ((await arrow.getAttribute("aria-expanded")) !== "true") await arrow.click();
    await expect(arrow).toHaveAttribute("aria-expanded", "true", { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/** The project in front. The rows can change place while the pointer is on its way: asked again until its tabs are there. */
async function enter(page: Page): Promise<void> {
  await expect(async () => {
    if (!await tab(page, kept).isVisible()) await page.getByTestId("project-toggle-orto").click();
    await expect(tab(page, kept)).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 40_000 });
}

/** The marks of a close live five minutes: what is left after them is what the records say. */
async function forgetTheClose(page: Page): Promise<void> {
  await page.request.put(`${E2E_BASE}/api/ui-state/tombstones-browser`, { data: [] });
  await page.evaluate(() => { for (const key of ["browser-context-tombstones", "project-view-tombstones"]) localStorage.removeItem(key); });
}

/** Gone, out of the record, and gone still once the record is read again. `behind`: the project is not in front, and
 *  reads its record when it is opened. */
async function expectClosedForGood(page: Page, { phone = false, behind = false } = {}): Promise<void> {
  await expect(row(page, closing), "the row is still there").toHaveCount(0, { timeout: 12_000 });
  await expect(tab(page, closing), "the tab is still there").toHaveCount(0);
  await expect(row(page, kept), "the other one went too").toHaveCount(1);
  const record = `/api/ui-state/${projectPanesKey(project)}`;
  await expect.poll(async () => JSON.stringify(await (await page.request.get(`${E2E_BASE}${record}`)).json()), { message: "the project's record still holds it" }).not.toContain(closing);
  await forgetTheClose(page);
  const joined = phone ? null : page.waitForResponse((r) => r.request().method() === "GET" && r.url().endsWith(record), { timeout: 30_000 });
  await page.reload();
  // A phone comes back on the column or on the project, whichever was last: opened only where it is off the screen.
  if (phone) await expect(async () => {
    if (!await page.getByTestId("project-chevron-orto").isVisible()) await openPhoneColumn(page);
    await expect(page.getByTestId("project-chevron-orto")).toBeInViewport({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  if (behind) await enter(page);
  await joined;
  await unfold(page);
  await expect(row(page, kept)).toHaveCount(1, { timeout: 20_000 });
  await expect(row(page, closing), "it came back after a reload").toHaveCount(0);
}

const WAYS: Record<string, (page: Page) => Promise<void>> = {
  "the circle of its row": async (page) => {
    await row(page, closing).hover();
    await row(page, closing).locator(".row-actions button").last().click();
  },
  "the middle button on its row": (page) => row(page, closing).click({ button: "middle" }),
  "the menu of its row": async (page) => {
    await row(page, closing).click({ button: "right" });
    await page.getByText("Chiudi browser", { exact: true }).click();
  },
  "the X of its tab": async (page) => {
    await bringTabForward(tab(page, closing));
    await tab(page, closing).hover();
    await tab(page, closing).getByTestId("pane-tab-close").click();
  },
  "the middle button on its tab": (page) => tab(page, closing).click({ button: "middle" }),
  // The desktop shell's shortcut: the page runs as the shell.
  "the keys": async (page) => {
    await bringTabForward(tab(page, closing));
    await page.keyboard.press("Meta+w");
  },
};

for (const [way, close] of Object.entries(WAYS)) {
  test(`inside a project, an empty new tab closes with ${way} and does not come back`, async ({ page, request }) => {
    await seedInside(request);
    if (way === "the keys") await fakeTauriShell(page, () => () => null);
    await open(page);
    await enter(page);
    await unfold(page);
    await expect(row(page, closing)).toHaveCount(1, { timeout: 20_000 });
    await expect(tab(page, closing)).toBeVisible({ timeout: 20_000 });
    await close(page);
    await expectClosedForGood(page);
  });

  test(`out of a project, an empty new tab closes with ${way} and does not come back`, async ({ page, request }) => {
    await seedOutside(request);
    if (way === "the keys") await fakeTauriShell(page, () => () => null);
    await open(page);
    await expect(row(page, closing)).toHaveCount(1, { timeout: 20_000 });
    await close(page);
    // No closed row either: there is nothing in it to come back to.
    await expect(tab(page, closing)).toHaveCount(0, { timeout: 12_000 });
    await expect(row(page, closing)).toHaveCount(0);
    await forgetTheClose(page);
    await page.reload();
    await expect(tab(page, kept)).toHaveCount(1, { timeout: 20_000 });
    await expect(tab(page, closing), "it came back after a reload").toHaveCount(0);
    await expect(row(page, closing)).toHaveCount(0);
  });
}

test("a project nobody has on screen: its empty new tab closes from the column", async ({ page, request }) => {
  await seedInside(request);
  await open(page);
  await page.getByRole("treeitem", { name: "Lista della spesa", exact: true }).click();
  await unfold(page);
  await expect(row(page, closing)).toHaveCount(1, { timeout: 20_000 });
  await WAYS["the circle of its row"]!(page);
  await expectClosedForGood(page, { behind: true });
});

test("closed in one window it leaves the other, and neither brings it back", async ({ page, browser, request }) => {
  await seedInside(request);
  const elsewhere = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "it-IT" });
  const other = await elsewhere.newPage();
  try {
    for (const p of [page, other]) {
      await open(p);
      await enter(p);
      await unfold(p);
      await expect(tab(p, closing)).toBeVisible({ timeout: 20_000 });
    }
    await WAYS["the circle of its row"]!(page);
    await expect(row(page, closing)).toHaveCount(0, { timeout: 12_000 });
    await expect(row(other, closing), "the other window still shows it").toHaveCount(0, { timeout: 12_000 });
    await expect(tab(other, kept)).toHaveCount(1);
    // The other window writes its own record too: another tab there, saved, must not bring this one with it.
    await tab(other, kept).click();
    await other.getByTestId("browser-new-tab-input").filter({ visible: true }).fill("semi");
    await other.getByTestId("project-toggle-orto").hover();
    await other.locator('.row-head:has([data-testid="project-toggle-orto"]) > .row-add button').click();
    await expect.poll(async () => ((await (await request.get(`${E2E_BASE}/api/ui-state/${projectPanesKey(project)}`)).json()) as { value: { nonChatPanes: { id: string }[] } }).value.nonChatPanes.map((p) => p.id).filter((id) => id !== kept).length, { message: "the other window saved its new tab" }).toBe(1);
    await forgetTheClose(other);
    await other.reload();
    await unfold(other);
    await expect(row(other, kept)).toHaveCount(1, { timeout: 20_000 });
    await expectClosedForGood(page);
    await expect(row(other, closing)).toHaveCount(0);
  } finally { await elsewhere.close(); }
});

for (const inside of [true, false]) {
  test(`on a phone it closes from the menu of a long press (${inside ? "inside" : "out of"} a project)`, async ({ browser, request }) => {
    await (inside ? seedInside : seedOutside)(request);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "it-IT" });
    const page = await context.newPage();
    try {
      await open(page, true);
      if (inside) await unfold(page);
      await expect(row(page, closing)).toBeVisible({ timeout: 20_000 });
      const command = page.getByText("Chiudi browser", { exact: true });
      await longPress(page, `[data-row-exit="${closing}"].row-card`, { until: command });
      await command.tap();
      if (inside) await expectClosedForGood(page, { phone: true });
      else await expect(row(page, closing).locator('[data-row-name="browser"]')).toHaveCount(0, { timeout: 12_000 });
    } finally { await context.close(); }
  });
}

test("the «+» of a project goes to its empty new tab, and makes another when something is written in it", async ({ page, request }) => {
  await resetPaneStore(request, []);
  await resetProjectPanes(request, project);
  await seedProjectInnerPanes(request, project, [blank(kept)], [inner]);
  await seedProjectPane(request, project);
  await open(page);
  await enter(page);
  await unfold(page);
  await bringTabForward(tab(page, `chat:${inner}`));
  const news = page.locator('[aria-label="Topics sidebar"] [data-row-exit^="browser:"].row-card');
  await expect(news).toHaveCount(1);
  const plus = async () => {
    await page.getByTestId("project-toggle-orto").hover();
    await page.locator('.row-head:has([data-testid="project-toggle-orto"]) > .row-add button').click();
  };
  const field = page.getByTestId("browser-new-tab-input").filter({ visible: true });
  await plus();
  await expect(tab(page, kept)).toHaveAttribute("data-active", "true");
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await bringTabForward(tab(page, `chat:${inner}`));
  await plus();
  await expect(tab(page, kept)).toHaveAttribute("data-active", "true");
  await expect(news, "the «+» opened another empty one").toHaveCount(1);
  // Something written in it is somebody's work: the next one is new.
  await field.fill("comprare i semi di zucca");
  await plus();
  await expect(news).toHaveCount(2);
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
});

// The «+» of the row stands on an open project alone, and never under a finger: a shut one has the same gesture in its menu.
for (const phone of [false, true]) {
  test(`a shut project makes a new tab from its menu, ${phone ? "held down with a finger" : "with the right button"}`, async ({ browser, request }) => {
    await resetPaneStore(request, [free]);
    await resetProjectPanes(request, project);
    await seedProjectInnerPanes(request, project, [], [inner]);
    await seedProjectPane(request, project);
    const context = await browser.newContext(phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: "it-IT" }
      : { viewport: { width: 1280, height: 800 }, locale: "it-IT" });
    const page = await context.newPage();
    try {
      await open(page, phone);
      const arrow = page.getByTestId("project-chevron-orto");
      await expect(async () => {
        if ((await arrow.getAttribute("aria-expanded")) === "true") await arrow.click();
        await expect(arrow).toHaveAttribute("aria-expanded", "false", { timeout: 1_000 });
      }).toPass({ timeout: 20_000 });
      const command = page.getByTestId("project-menu-new-tab");
      if (phone) {
        await longPress(page, '.row-card:has([data-testid="project-toggle-orto"])', { until: command });
        await command.tap();
      } else {
        await page.getByTestId("project-toggle-orto").click({ button: "right" });
        await command.click();
      }
      await expect(page.getByTestId("browser-new-tab-input").filter({ visible: true }), "the new tab is in front").toBeVisible({ timeout: 20_000 });
      const record = `${E2E_BASE}/api/ui-state/${projectPanesKey(project)}`;
      await expect.poll(async () => ((await (await request.get(record)).json()) as { value: { nonChatPanes: { type: string }[] } }).value.nonChatPanes.filter((p) => p.type === "browser").length, { message: "it is in the project" }).toBe(1);
    } finally { await context.close(); }
  });
}
