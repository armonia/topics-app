/**
 * A page of a project, clicked in the column by a device that has never opened
 * it: every test starts from an empty browser profile, and the only thing that
 * knows the page is the server. On a desktop and on a phone, on both engines.
 *
 * `PAGE_COLD_SHOTS=<dir>` also writes what each click shows, `PAGE_COLD_TAG`
 * names it.
 *
 * @covers SIDEBAR-PAGE-01
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createTopic, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerPanes } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { waitForLayoutSettled } from "./helpers/layout";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", colorScheme: "dark" });
test.describe.configure({ timeout: 90_000 });

const SHOTS = process.env.PAGE_COLD_SHOTS;
const NAME = "listino-tablet";
const ROOT = canonicalTmpDir("e2e-page-cold");
const PROJECT = join(ROOT, NAME);
const SITE = "https://negozio.example.test";
const page1 = { id: "browser:7d0e6c52-0001-4a4a-8a8a-000000000001", type: "browser", title: "Tablet da 11 pollici", url: `${SITE}/tablet` };
const page2 = { id: "browser:7d0e6c52-0002-4a4a-8a8a-000000000002", type: "browser", title: "Custodie", url: `${SITE}/custodie` };
const GONE = "Questa pagina non c'è più";
let chatId = "";

test.beforeEach(async ({ request, page }) => {
  mkdirSync(PROJECT, { recursive: true });
  chatId = (await createTopic(request, "Confronto prezzi", { projectPath: PROJECT })).id;
  await resetPaneStore(request, []);
  await pins(request, []);
  await seedProjectInnerPanes(request, PROJECT, [page1, page2], [chatId]);
  await site(page);
});
test.afterEach(async ({ request }) => {
  await pins(request, []);
  await deleteTopic(request, chatId);
});
test.afterAll(() => removeTmpDir(ROOT));

/** The pinned rows, as another device left them: they are synced. */
async function pins(request: APIRequestContext, pinnedItems: string[]): Promise<void> {
  const put = await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
    data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems, pinnedLayout: [] },
  });
  expect(put.ok()).toBeTruthy();
}

/** The closes another device tells the others about. */
async function closedElsewhere(request: APIRequestContext, paneIds: string[]): Promise<void> {
  const put = await request.put(`${E2E_BASE}/api/ui-state/tombstones-browser`, {
    data: { entries: paneIds.map((id) => ({ id: id.slice("browser:".length), ts: Date.now() })) },
  });
  expect(put.ok()).toBeTruthy();
}

/** The two pages, answered here and shown in the web client's own frame: the
 *  server is told they can be framed, and no Chromium of its own is asked. */
async function site(page: Page): Promise<void> {
  await page.route(`${SITE}/**`, (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<body style="font:16px system-ui;margin:32px;background:#fff;color:#111"><h1>${new URL(route.request().url()).pathname.slice(1)}</h1><p>Prezzi aggiornati a oggi.</p></body>`,
  }));
  await page.routeWebSocket(/\/ws\/browser\//, (ws) => {
    ws.onMessage((raw) => {
      let msg: { type?: string; url?: string; phase?: string } = {};
      try { msg = JSON.parse(String(raw)) as typeof msg; } catch { return; }
      if (msg.type === "nav" && msg.phase === "request" && msg.url) ws.send(JSON.stringify({ type: "nav", phase: "response", url: msg.url }));
      if (msg.type === "set_render") ws.send(JSON.stringify({ type: "render_mode", mode: "video" }));
    });
  });
  await page.route(/\/api\/browsers\/[^/]+\/interact$/, (route) => route.fulfill({ json: { ok: true } }));
  await page.route(/\/api\/browsers\/framable/, (route) => route.fulfill({ json: { framable: true } }));
}

const column = (page: Page) => page.locator('[aria-label="Topics sidebar"]');
const pageRow = (page: Page, name: string): Locator => column(page).locator('[data-row-name="browser"]').filter({ hasText: name });
const project = (page: Page) => page.getByTestId("project-window").filter({ visible: true });
const shown = (page: Page) => page.frameLocator('[data-testid="browser-iframe"]:visible').locator("h1");
const rootTabs = async (request: APIRequestContext) => {
  const body = (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).json()) as { value?: { panes?: Record<string, unknown> } };
  return Object.keys(body.value?.panes ?? {});
};

/** The column with the project's rows in sight; the project has no tab open. */
async function openColumn(page: Page): Promise<void> {
  await page.goto("/");
  await expect(column(page)).toBeVisible({ timeout: 15_000 });
  // Unfolded by its arrow: a press on the name would open the project, and the page with it.
  await column(page).getByTestId(`project-chevron-${NAME}`).click();
  await expect(pageRow(page, page1.title)).toBeVisible({ timeout: 15_000 });
  await expect(project(page)).toHaveCount(0);
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await waitForLayoutSettled(page);
  await page.screenshot({ path: join(SHOTS, `${process.env.PAGE_COLD_TAG ?? "dopo"}-${name}.png`) });
}

for (const width of [1440, 390] as const) {
  test.describe(`at ${width}`, () => {
    test.use(width === 390
      ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true }
      : { viewport: { width, height: 900 } });

    test("the click opens that page, in its project", async ({ page, request }) => {
      await openColumn(page);
      expect(await page.evaluate(() => localStorage.getItem("topics-browser-origin-v1")), "this device has never opened a page").toBeNull();
      await pageRow(page, page2.title).click();
      // Whatever the click shows, the page or a blank tab: that is what the picture is of.
      await expect(page.locator('[data-testid="browser-iframe"], [data-testid="browser-new-tab-input"]').filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
      await shot(page, `${width}-${test.info().project.name}`);
      await expect(project(page)).toHaveCount(1, { timeout: 15_000 });
      await expect(shown(page)).toHaveText("custodie", { timeout: 20_000 });
      // The page is a tab of its project, and nowhere else.
      await expect(page.locator('[data-testid="browser-new-tab-input"]').filter({ visible: true })).toHaveCount(0);
      expect((await rootTabs(request)).filter((id) => id.startsWith("browser:"))).toEqual([]);
    });

    test("a page closed on another device has no row, and its project opens without it", async ({ page, request }) => {
      await openColumn(page);
      await expect(pageRow(page, page2.title)).toHaveCount(1);
      await seedProjectInnerPanes(request, PROJECT, [page1], [chatId]);
      await expect(pageRow(page, page2.title)).toHaveCount(0, { timeout: 15_000 });
      await pageRow(page, page1.title).click();
      await expect(shown(page)).toHaveText("tablet", { timeout: 20_000 });
      await expect(page.locator(`[data-pane-id="${page2.id}"]`)).toHaveCount(0);
      await page.reload();
      await expect(project(page)).toHaveCount(1, { timeout: 15_000 });
      await expect(page.locator(`[data-pane-id="${page2.id}"]`)).toHaveCount(0);
    });

    test("a page nobody has any more is said in words, with no blank tab", async ({ page, request }) => {
      const lost = "browser:7d0e6c52-0009-4a4a-8a8a-000000000009";
      await pins(request, [lost]);
      await openColumn(page);
      const pinned = column(page).locator(`[data-pinned-tile="${lost}"], [data-row-exit="${lost}"]`).first();
      // With no name of its own it is called what its tab would be, in the language of the app.
      await expect(pinned).toContainText("Nuova tab");
      await pinned.click();
      await expect(page.getByTestId("toast").filter({ hasText: GONE })).toBeVisible({ timeout: 10_000 });
      await shot(page, `sparita-${width}-${test.info().project.name}`);
      expect((await rootTabs(request)).filter((id) => id.startsWith("browser:"))).toEqual([]);
    });
  });
}

test("closed on another device while the row is still there: its project opens without it, and says so", async ({ page, request }) => {
  const shut = { ...page2, id: "browser:7d0e6c52-0003-4a4a-8a8a-000000000003" };
  await seedProjectInnerPanes(request, PROJECT, [page1, shut], [chatId]);
  await openColumn(page);
  await expect(pageRow(page, shut.title)).toBeVisible();
  // The other device says what it closed before it saves the tabs it has left.
  await closedElsewhere(request, [shut.id]);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("browser-context-tombstones") ?? ""), { timeout: 10_000 }).toContain(shut.id.slice("browser:".length));
  await pageRow(page, shut.title).click();
  await expect(project(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByTestId("toast").filter({ hasText: GONE })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(`[data-pane-id="${shut.id}"]`)).toHaveCount(0);
  await closedElsewhere(request, []);
});

test("a pinned page closed on another device comes back in its project, on its address", async ({ page, request }) => {
  await seedProjectInnerPanes(request, PROJECT, [page1], [chatId]);
  await pins(request, [page2.id]);
  await seedPaneStore(request, () => ({
    panes: {}, projects: {}, groupOrder: ["group:default"],
    groups: { "group:default": { id: "group:default", paneIds: [], splitRatio: 1, splitAxis: "horizontal" } },
    closedStack: [{ id: "closed-cases", closedAt: Date.now() - 60_000, pane: page2, groupId: "g", groupIndex: 1, level: "project", projectPath: PROJECT, focusedAtClose: false, tabOrderSnapshot: [], seq: 1 }],
  }));
  await openColumn(page);
  await column(page).getByText(page2.title, { exact: true }).first().click();
  await expect(project(page)).toHaveCount(1, { timeout: 15_000 });
  await expect(shown(page)).toHaveText("custodie", { timeout: 20_000 });
  expect((await rootTabs(request)).filter((id) => id.startsWith("browser:"))).toEqual([]);
});
