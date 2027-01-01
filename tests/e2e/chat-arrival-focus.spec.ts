/**
 * A chat reached by a link comes up on its own time: the keyboard belongs to
 * what the person has opened in the meantime, and the chat does not come back in
 * front of the page they went to.
 *
 * The history is held back: the second time the field is given the focus is when
 * the chat turns out empty, which on a busy server is long after the arrival.
 *
 * @covers COMPOSER-FOCUS-01
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { pressUserCard } from "./helpers/user-card";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

const ROOT = canonicalTmpDir("e2e-arrival-focus");
const PROJECT = join(ROOT, "arrivo");
const made: string[] = [];

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  await resetPaneStore(request, []);
});
test.afterEach(async ({ request }) => { for (const id of made.splice(0)) await deleteTopic(request, id).catch(() => {}); });
test.afterAll(() => removeTmpDir(ROOT));

const composer = (page: Page) => page.getByTestId("chat-message-input").filter({ visible: true });
const centered = (page: Page) => page.locator('[data-testid="chat-input-area"]:visible');

/** Holds every answer about the history until it is let go. */
async function holdHistory(page: Page): Promise<() => void> {
  let letGo = () => {};
  const free = new Promise<void>((resolve) => { letGo = resolve; });
  await page.route("**/history/**", async (route) => { await free; await route.continue().catch(() => {}); });
  return letGo;
}

/** Every element that takes the focus from now on, by test id or tag. */
async function watchFocus(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __focus: string[] }).__focus = seen;
    document.addEventListener("focusin", (e) => { const el = e.target as HTMLElement; seen.push(el.dataset.testid ?? el.tagName); }, true);
  });
  return () => page.evaluate(() => (window as unknown as { __focus: string[] }).__focus);
}

/** The chat has turned out empty and its field has gone to the middle, and the two frames in which it asks for the focus are over. */
async function historyLands(page: Page, letGo: () => void): Promise<void> {
  letGo();
  await expect(centered(page)).toHaveAttribute("data-composer-centered", "true", { timeout: 20_000 });
  await page.evaluate(() => new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 120))); }));
}

async function openByLink(page: Page, id: string): Promise<() => void> {
  const letGo = await holdHistory(page);
  await page.goto(`${E2E_BASE}/topic/${id}`);
  await expect(composer(page)).toBeFocused({ timeout: 20_000 });
  await expect(centered(page)).toHaveAttribute("data-composer-centered", "false");
  return letGo;
}

const OPENED: Record<string, (page: Page) => Promise<void>> = {
  "the user menu from the keyboard": async (page) => {
    await page.keyboard.press("Control+,");
    await expect(page.getByTestId("account-identity")).toBeFocused({ timeout: 10_000 });
  },
  "the user menu from the pointer": async (page) => {
    await pressUserCard(page.getByTestId("identity-me-profile"));
    await expect(page.getByTestId("profile-menu")).toBeVisible({ timeout: 10_000 });
  },
  "the palette": async (page) => {
    await page.keyboard.press("ControlOrMeta+k");
    await expect(page.getByTestId("command-palette").locator("textarea, input").first()).toBeFocused({ timeout: 10_000 });
  },
  "a confirmation": async (page) => {
    await composer(page).fill("/clear");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 10_000 });
    await expect(composer(page)).not.toBeFocused();
  },
  "a field one is writing in": async (page) => {
    await page.evaluate(() => {
      const field = document.createElement("input");
      field.id = "elsewhere";
      field.style.cssText = "position:fixed;right:24px;top:80px;z-index:9;background:#fff";
      document.body.append(field);
    });
    await page.locator("#elsewhere").click();
    await page.keyboard.type("sto scriv");
  },
};

for (const where of ["loose", "in a project"] as const) {
  for (const [what, open] of Object.entries(OPENED)) {
    test(`${where}: ${what} keeps the keyboard when the chat turns out empty`, async ({ page, request }) => {
      const { id } = await createTopic(request, "Preventivo", where === "loose" ? {} : { projectPath: PROJECT });
      made.push(id);
      const letGo = await openByLink(page, id);
      await open(page);
      const seen = await watchFocus(page);
      await historyLands(page, letGo);
      expect(await seen(), "nobody moved the focus").toEqual([]);
      await expect(composer(page)).not.toBeFocused();
      if (what.startsWith("a field")) {
        await page.keyboard.type("endo");
        await expect(page.locator("#elsewhere")).toHaveValue("sto scrivendo");
      }
    });
  }

  test(`${where}: the Settings opened after a link stay in front`, async ({ page, request }) => {
    const { id } = await createTopic(request, "Preventivo", where === "loose" ? {} : { projectPath: PROJECT });
    made.push(id);
    const letGo = await openByLink(page, id);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } })));
    await expect(page.getByTestId("settings-pane")).toBeVisible({ timeout: 10_000 });
    await historyLands(page, letGo).catch(() => {});
    // The link asks again once the start has been quiet for 400 ms.
    await expect.poll(() => page.evaluate(() => performance.now()), { timeout: 15_000 }).toBeGreaterThan(6_000);
    await expect(page.getByTestId("settings-pane")).toBeVisible();
    await expect(composer(page)).toHaveCount(0);
  });

  test(`${where}: a chat opened and nothing else can be written in at once, before its history and after`, async ({ page, request }) => {
    const { id } = await createTopic(request, "Preventivo", where === "loose" ? {} : { projectPath: PROJECT });
    made.push(id);
    const letGo = await openByLink(page, id);
    await page.keyboard.type("Buon");
    await historyLands(page, letGo);
    await page.keyboard.type("giorno");
    await expect(composer(page)).toHaveValue("Buongiorno");
  });
}

test("a chat chosen from the palette, and one from the column, take the keyboard from there", async ({ page, request }) => {
  const first = await createTopic(request, "Prima chat");
  const second = await createTopic(request, "Seconda chat");
  made.push(first.id, second.id);
  await resetPaneStore(request, [first.id, second.id]);
  await page.goto(`${E2E_BASE}/topic/${first.id}`);
  await expect(composer(page)).toBeFocused({ timeout: 20_000 });
  await page.keyboard.press("ControlOrMeta+k");
  const field = page.getByTestId("command-palette").locator("textarea, input").first();
  await expect(field).toBeFocused({ timeout: 10_000 });
  await page.keyboard.type("Seconda chat");
  await page.getByTestId("command-palette").locator('[role="option"][data-kind="chat"]').filter({ hasText: "Seconda chat" }).first().click();
  await expect(page.getByTestId(`pane-tab-${second.id}`)).toHaveAttribute("data-active", "true", { timeout: 10_000 });
  await expect(composer(page)).toBeFocused({ timeout: 10_000 });
  await page.getByRole("treeitem", { name: /Prima chat/ }).first().click();
  await expect(page.getByTestId(`pane-tab-${first.id}`)).toHaveAttribute("data-active", "true", { timeout: 10_000 });
  await expect(composer(page)).toBeFocused({ timeout: 10_000 });
});

test("closing a pinned tab that cannot close says why", async ({ page, request }) => {
  const { id } = await createTopic(request, "Fissata");
  made.push(id);
  await resetPaneStore(request, [id]);
  await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [id], pinnedLayout: [] } });
  // ⌘W is the desktop app's: its shell, faked.
  await fakeTauriShell(page, () => (cmd: string) => Promise.resolve(cmd.startsWith("browser_take_") ? [] : null));
  await page.addInitScript(() => localStorage.setItem("app-settings", JSON.stringify({ pinnedClosable: false })));
  await page.goto(`${E2E_BASE}/topic/${id}`);
  await expect(composer(page)).toBeFocused({ timeout: 20_000 });
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true })));
  await expect(page.getByTestId("toast").filter({ hasText: "È fissata: rimuovila dai Fissati per chiuderla" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId(`pane-tab-${id}`)).toBeVisible();
  await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [] } });
});
