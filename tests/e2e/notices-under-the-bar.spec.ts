/**
 * A NOTICE AT THE TOP OF A PANE STARTS AT THE FOOT OF THE BAR (CHROME-UNDER-01).
 *
 * A new tab goes behind the bar, and the notice over it went there too: the name of the pane, the address that does not
 * answer and its retry were written one over the other. Here the boxes of the bar and of the notice are measured, and
 * the retry is pressed. With `SHOT_DIR` set every scene is photographed first.
 *
 * @covers CHROME-UNDER-01
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { closeAllBrowserContexts, createTopic, deleteTopic, seedPaneStore } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { noticeUnderBar } from "./helpers/notice-under-bar";
import { ownShare } from "./helpers/on-top";
import { openSplitProject, type SplitScene } from "./helpers/split-project";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 90_000 });

const ROOT = canonicalTmpDir("e2e-notices-bar");
const PROJECT = join(ROOT, "negozio-online");
/** Nobody listens there: the server itself is asked. */
const DEAD = "http://localhost:59999/";
let chat = "";
let n = 0;

test.beforeAll(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(join(PROJECT, "package.json"), "{}");
  chat = (await createTopic(request, "Rifinire la pagina dei prezzi", { projectPath: PROJECT })).id;
});
test.afterAll(async ({ request }) => {
  await closeAllBrowserContexts(request).catch(() => {});
  await deleteTopic(request, chat).catch(() => {});
  removeTmpDir(ROOT);
});

const scene = (url: string, over: Partial<SplitScene>): SplitScene => {
  const id = `browser:notice-${Date.now()}-${n++}`;
  return { project: PROJECT, chats: [chat], others: [{ id, type: "browser", title: "Anteprima del negozio", url }], cells: [[`chat:${chat}`], [id]], tabs: "side", column: false, width: 1440, ...over };
};
const shoot = async (page: Page, name: string) => {
  if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `${name}-${test.info().project.name}.png`) });
};

/** Below the bar with no second gap, nothing over it, and its retry answers the hand. */
async function expectWhole(page: Page, testId: string, why: string): Promise<void> {
  const { gap } = await noticeUnderBar(page, testId);
  expect(gap, `${why}: the notice starts below the bar`).toBeGreaterThanOrEqual(0);
  expect(gap, `${why}: and the bar's room is counted once`).toBeLessThanOrEqual(8);
  const own = await ownShare(page, `[data-testid="${testId}"]`);
  expect(Math.min(...own), `${why}: nothing lies over it`).toBeGreaterThanOrEqual(0.97);
}
/** The same port is asked again, by a real press. */
async function pressRetry(page: Page, testId: string): Promise<void> {
  const asked = page.waitForRequest((r) => r.url().includes("/api/browsers/port-listening"), { timeout: 10_000 });
  await page.getByTestId(testId).getByRole("button", { name: /Riprova/ }).click({ timeout: 10_000 });
  await asked;
  await expect(page.getByTestId(testId)).toBeVisible();
}

for (const tabs of ["side", "top"] as const) for (const dark of [true, false]) {
  test(`an address nobody answers on, tabs ${tabs}, ${dark ? "dark" : "light"}: read whole, in its cell and expanded`, async ({ browser }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
    const tag = `notice-${tabs}-${dark ? "dark" : "light"}`;
    const page = await openSplitProject(browser, scene(DEAD, { tabs, dark }));
    try {
      const notice = page.getByTestId("browser-loopback-down");
      await expect(notice).toBeVisible({ timeout: 30_000 });
      await shoot(page, `${tag}-0`);
      await expectWhole(page, "browser-loopback-down", "in its cell");
      await pressRetry(page, "browser-loopback-down");
      await notice.getByText(/Nessuno risponde/).click();
      await page.keyboard.press("Meta+e");
      await expect(page.locator("[data-pane-zoom]")).toHaveCount(1);
      await expect(page.getByTestId("cell-header-zoom").filter({ visible: true })).toHaveCount(1);
      await shoot(page, `${tag}-1`);
      await expectWhole(page, "browser-loopback-down", "expanded");
      await pressRetry(page, "browser-loopback-down");
      // Below it the new tab gives back no second bar: its field is a hand away.
      const field = page.locator("[data-new-tab-page]").filter({ visible: true });
      const room = await field.evaluate((el) => Number.parseFloat(getComputedStyle(el).getPropertyValue("--chat-gutter")) || 0);
      expect(room, "the page under the notice does not count the bar again").toBe(0);
    } finally { await page.context().close(); }
  });
}

test("on a phone the notice is below the title and the status bar", async ({ browser, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
  const id = `browser:notice-phone-${Date.now()}`;
  await seedPaneStore(request, () => ({
    panes: { [id]: { id, type: "browser", title: "Anteprima del negozio", url: DEAD } },
    groups: { "group:default": { id: "group:default", paneIds: [id], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {}, groupOrder: ["group:default"], closedStack: [],
  }));
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, locale: "it-IT", viewport: { width: 390, height: 844 }, colorScheme: "light", hasTouch: true });
  const page = await context.newPage();
  try {
    await page.goto("/");
    // The list opens over the pane: its row is the door.
    const drawer = page.locator("[data-drawer]");
    await expect(drawer).toHaveAttribute("data-drawer", "open", { timeout: 20_000 });
    await page.locator('[aria-label="Topics sidebar"]').first().getByText("Anteprima del negozio", { exact: true }).first().tap();
    await expect(drawer).toHaveAttribute("data-drawer", "closed");
    await expect(page.getByTestId("browser-loopback-down")).toBeVisible({ timeout: 30_000 });
    await shoot(page, "notice-phone");
    await expectWhole(page, "browser-loopback-down", "on a phone");
    await pressRetry(page, "browser-loopback-down");
  } finally { await context.close(); }
});

for (const blank of [false, true]) {
  test(`the Mac's own view, ${blank ? "a new tab" : "a page"} that failed: the notice is below the bar${blank ? "" : " and the page below the notice"}`, async ({ browser }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
    const page = await openSplitProject(browser, scene(blank ? "about:blank" : "https://example.com/", {
      mac: true,
      prepare: (p) => fakeTauriShell(p, () => {
        const w = window as unknown as { __views: { x: number; y: number }[] };
        w.__views = [];
        return (cmd: string, args?: unknown) => {
          if (cmd === "browser_set_bounds" || cmd === "browser_open") w.__views.push(args as { x: number; y: number });
          if (cmd === "browser_take_nav_errors") return Promise.resolve([{ url: "https://example.com/", description: "A server with the specified hostname could not be found.", code: -1003 }]);
          if (cmd === "browser_devtools_open") return Promise.resolve(false);
          if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return Promise.resolve([]);
          return Promise.resolve(null);
        };
      }),
    }));
    try {
      await expect(page.getByTestId("browser-nav-error")).toBeVisible({ timeout: 30_000 });
      await shoot(page, `notice-native-${blank ? "blank" : "page"}`);
      await expectWhole(page, "browser-nav-error", "in the Mac's app");
      if (blank) return;
      const { bottom } = await noticeUnderBar(page, "browser-nav-error");
      const view = () => page.evaluate(() => (window as unknown as { __views: { x: number; y: number }[] }).__views.filter((v) => v.x >= 0).at(-1)?.y ?? -1);
      await expect.poll(view, { message: "the native page is put below the notice" }).toBeGreaterThanOrEqual(Math.floor(bottom));
    } finally { await page.context().close(); }
  });
}
