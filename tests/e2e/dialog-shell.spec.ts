/**
 * One shell for every dialog: it opens with the focus inside, Escape closes it
 * and gives the focus back, a popover opened from it stays above it, and on the
 * phone it is a sheet on the bottom edge.
 *
 * @covers DIALOG-01
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, resetPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { reachVersionChip } from "./helpers/open-version-chip";

hermetic(test);

const NAME = "Rivedere il contratto di fornitura";
const topics: string[] = [];

test.beforeAll(async ({ request }) => { topics.push((await createTopic(request, NAME)).id); });
test.afterAll(async ({ request }) => { await cleanupAll(request, { topics }); });
test.beforeEach(async ({ request, page, context }) => {
  test.info().annotations.push({ type: "spec", description: "DIALOG-01" });
  await resetPaneStore(request, topics);
  await page.route("**/api/version", (r) => r.fulfill({ json: { version: "9.9.9" }, headers: { "Cache-Control": "no-store" } }));
  await context.route("**/changelog.json", (r) => r.fulfill({ json: [{
    version: "9.9.9", date: "2026-12-23",
    sections: { new: [{ it: "Dialoghi su un guscio solo", en: "", scope: "chat" }], fixes: [], perf: [], internal: [] },
  }] }));
});

const row = (page: Page) => page.getByRole("treeitem", { name: NAME });

interface Case {
  name: string;
  width: number;
  dialog: (page: Page) => Locator;
  open: (page: Page) => Promise<void>;
  /** Opened by a chord, so the field that had the focus is known and gets it back. */
  chord?: boolean;
}

const CASES: Case[] = [
  {
    name: "keyboard shortcuts", width: 420, chord: true,
    dialog: (page) => page.getByRole("dialog", { name: "Scorciatoie da tastiera" }),
    open: async (page) => { await page.keyboard.press("Meta+Slash"); },
  },
  {
    name: "new chat", width: 420, chord: true,
    dialog: (page) => page.getByRole("dialog", { name: "Nuova chat" }),
    open: async (page) => { await page.keyboard.press("Meta+Shift+n"); },
  },
  {
    name: "chat settings", width: 560,
    dialog: (page) => page.getByRole("dialog", { name: `Impostazioni di ${NAME}` }),
    open: async (page) => {
      await page.getByTestId(`pane-tab-${topics[0]}`).click({ button: "right" });
      await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
    },
  },
  {
    name: "changelog", width: 880,
    dialog: (page) => page.getByRole("dialog", { name: "Novità" }),
    open: async (page) => { await (await reachVersionChip(page)).click(); await page.getByTestId("changelog-open").click(); },
  },
  {
    name: "a question", width: 420,
    dialog: (page) => page.getByRole("dialog", { name: "Archiviare il topic?" }),
    open: async (page) => {
      await row(page).click({ button: "right" });
      await page.getByRole("menu").getByRole("menuitem", { name: "Archivia" }).click();
    },
  },
];

const focusInside = (dialog: Locator) => dialog.evaluate((el) => el.contains(document.activeElement));

for (const c of CASES) {
  test(`DIALOG-01: ${c.name}, on the desktop`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await goToApp(page);
    await expect(row(page)).toBeVisible({ timeout: 15_000 });
    const composer = page.getByRole("textbox", { name: /Campo del messaggio/ }).first();
    if (c.chord) {
      await expect(composer).toBeVisible({ timeout: 15_000 });
      await composer.focus();
    }
    await c.open(page);
    const dialog = c.dialog(page);
    await expect(dialog).toBeVisible();
    await expect.poll(() => focusInside(dialog)).toBe(true);
    // The entrance scales the card: measured on the layout box.
    expect(await dialog.evaluate((el) => (el as HTMLElement).offsetWidth)).toBe(c.width);
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    // Tab walks round inside it.
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+Tab");
    expect(await focusInside(dialog)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    if (c.chord) await expect(composer).toBeFocused();
  });
}

test("DIALOG-01b: a selector opened from a dialog is above it, and takes the first Escape", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  const settings = CASES.find((c) => c.name === "chat settings")!;
  await settings.open(page);
  const dialog = settings.dialog(page);
  await dialog.getByTestId("topic-settings-model").click();
  const popover = page.getByTestId("topic-settings-model-popover");
  await expect(popover).toBeVisible();
  const onTop = () => popover.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });
  await expect.poll(onTop, { message: "the selector is drawn over the dialog" }).toBe(true);
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(dialog).toBeVisible();

  // With something to lose, the question comes over the dialog that asks it.
  await dialog.getByRole("textbox").first().fill("Contratto rivisto");
  await page.keyboard.press("Escape");
  const question = page.getByRole("dialog", { name: "Ci sono modifiche non salvate." });
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Annulla" }).click();
  await expect(question).toHaveCount(0);
  await expect(dialog).toBeVisible();
});

test("DIALOG-01c: on the phone a dialog is a sheet on the bottom edge", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await goToApp(page);
  for (const c of CASES.filter((x) => x.chord)) {
    await c.open(page);
    const dialog = c.dialog(page);
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, bottom: r.bottom, below: r.top > 0 };
    })).toEqual({ left: 0, right: 375, bottom: 812, below: true });
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    // The veil above the sheet closes it.
    await page.mouse.click(180, 8);
    await expect(dialog).toHaveCount(0);
  }
});

test("DIALOG-01e: the palettes take their width from the same scale", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  const palettes = [
    { chord: "Meta+k", card: page.getByTestId("command-palette").locator(".native-occlude"), width: 880 },
    { chord: "Meta+p", card: page.getByTestId("file-search").getByRole("dialog"), width: 560 },
    { chord: "Meta+n", card: page.getByTestId("pane-add-menu"), width: 240 },
  ];
  for (const { chord, card, width } of palettes) {
    await page.keyboard.press(chord);
    await expect(card).toBeVisible();
    expect(await card.evaluate((el) => (el as HTMLElement).offsetWidth), chord).toBe(width);
    expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth), chord).toBeLessThanOrEqual(0);
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
  }
});

test("DIALOG-01f: the welcome keeps one width through its two steps", async ({ page }) => {
  for (const [viewport, card] of [[1440, 880], [375, 343]] as const) {
    await page.setViewportSize({ width: viewport, height: 812 });
    await goToApp(page);
    const welcome = page.getByTestId("first-run");
    // The welcome is a lazy chunk: until it mounts nobody hears the event.
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event("topics:open-first-run")));
      await expect(welcome).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    const measure = () => welcome.evaluate((el) => (el as HTMLElement).offsetWidth);
    await expect(welcome).toHaveAttribute("data-step", "intro");
    expect(await measure()).toBe(card);
    await page.getByTestId("first-run-start").click();
    await expect(welcome).toHaveAttribute("data-step", "setup");
    expect(await measure()).toBe(card);
  }
});
