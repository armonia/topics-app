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
import { openNotices } from "./helpers/system-notice";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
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
  /** Opened by a chord: the field that had the focus is the message box. */
  chord?: boolean;
  /** Where the focus is once it closes: what the person opened it from. */
  back?: (page: Page) => Locator;
  before?: (page: Page) => Promise<void>;
}

const composer = (page: Page) => page.getByRole("textbox", { name: /Campo del messaggio/ }).first();

const CASES: Case[] = [
  {
    name: "keyboard shortcuts", width: 420, chord: true,
    dialog: (page) => page.getByRole("dialog", { name: "Scorciatoie da tastiera" }),
    open: async (page) => { await page.keyboard.press("Meta+Slash"); },
    back: composer,
  },
  {
    name: "new chat", width: 420, chord: true,
    dialog: (page) => page.getByRole("dialog", { name: "Nuova chat" }),
    open: async (page) => { await page.keyboard.press("Meta+Shift+n"); },
    back: composer,
  },
  {
    name: "chat settings", width: 560,
    dialog: (page) => page.getByRole("dialog", { name: `Impostazioni di ${NAME}` }),
    open: async (page) => {
      await page.getByTestId(`pane-tab-${topics[0]}`).click({ button: "right" });
      await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
    },
    back: (page) => page.getByTestId(`pane-tab-${topics[0]}`),
  },
  {
    name: "changelog", width: 880,
    dialog: (page) => page.getByRole("dialog", { name: "Novità" }),
    open: async (page) => { await (await reachVersionChip(page)).click(); await page.getByTestId("changelog-open").click(); },
    back: (page) => page.getByTestId("identity-me-profile"),
  },
  {
    name: "a question", width: 420,
    dialog: (page) => page.getByRole("dialog", { name: "Archiviare il topic?" }),
    open: async (page) => {
      await row(page).click({ button: "right" });
      await page.getByRole("menu").getByRole("menuitem", { name: "Archivia" }).click();
    },
    back: row,
  },
  {
    name: "the signing key", width: 420,
    before: async (page) => {
      await fakeTauriShell(page, (key: string) => (cmd: string) => (cmd === "person_key_status" ? { state: "ok", remedy: null, managed: false } : cmd === "person_public_key" ? key : null), Buffer.alloc(64, 7).toString("base64"));
      await page.route("**/api/person-key", (route) => route.request().method() === "GET"
        ? route.fulfill({ json: { enrolled: false, fingerprint: null, codeChannel: false } })
        : route.fulfill({ status: 403, json: { error: "the phone approves it" } }));
      await page.route("**/api/app-settings", (route) => route.request().method() === "PUT"
        ? route.fulfill({ status: 403, json: { error: "only the person", code: "person_only" } }) : route.continue());
    },
    dialog: (page) => page.locator('[role="dialog"]').filter({ has: page.getByTestId("person-key-dialog") }),
    open: async (page) => {
      // Asked again until the start has looked at the key: only then a refusal is an offer.
      await expect(async () => {
        // Marked as the person's own act: the offer never follows a write the app sends by itself.
        await page.evaluate(() => fetch("/api/app-settings", { method: "PUT", body: "{}", personGesture: true } as RequestInit));
        await expect(page.getByTestId("person-key-notice")).toBeVisible({ timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      await openNotices(page);
      await page.getByTestId("person-key-action").click();
    },
    // Opened from the line of the system notices, which leaves with the offer: no opener to give the focus back to.
  },
];

async function openTopicOnPhone(page: Page) {
  const title = page.getByTestId("mobile-pane-title-text");
  if (!(await title.getByText(NAME).isVisible().catch(() => false))) await row(page).click();
  await expect(title).toContainText(NAME, { timeout: 15_000 });
}

const focusInside = (dialog: Locator) => dialog.evaluate((el) => el.contains(document.activeElement));

for (const c of CASES) {
  test(`DIALOG-01: ${c.name}, on the desktop`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await c.before?.(page);
    await goToApp(page);
    await expect(row(page)).toBeVisible({ timeout: 15_000 });
    if (c.back === composer) {
      await expect(composer(page)).toBeVisible({ timeout: 15_000 });
      await composer(page).focus();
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
    if (!c.back) return;
    const back = c.back(page);
    await expect.poll(() => back.evaluate((el) => el.contains(document.activeElement) || !!document.activeElement?.contains(el) && document.activeElement !== document.body), {
      message: "the focus is back where the dialog was opened from",
    }).toBe(true);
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

const SHEET = () => ({ left: 0, right: 375, bottom: 812, below: true });
const sheetBox = (dialog: Locator) => dialog.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, bottom: r.bottom, below: r.top > 0 };
});

/** One finger, down by `dy` from the top of the sheet. Plain events: WebKit has no `Touch` constructor. */
async function pull(dialog: Locator, dy: number) {
  await dialog.evaluate(async (el, distance) => {
    const x = innerWidth / 2;
    const y0 = el.getBoundingClientRect().top + 24;
    const target = document.elementFromPoint(x, y0) ?? el;
    const fire = (type: string, y: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      const touch = { target, clientX: x, clientY: y, identifier: 1 };
      Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : [touch] });
      Object.defineProperty(e, "changedTouches", { value: [touch] });
      target.dispatchEvent(e);
    };
    fire("touchstart", y0);
    for (let i = 1; i <= 10; i++) {
      fire("touchmove", y0 + (distance * i) / 10);
      await new Promise((r) => requestAnimationFrame(r));
    }
    // The finger rests before it lifts, or a short pull reads as a flick.
    await new Promise((r) => setTimeout(r, 150));
    fire("touchmove", y0 + distance);
    fire("touchend", y0 + distance);
  }, dy);
}

test("DIALOG-01c: on the phone a dialog is a sheet on the bottom edge, and a finger pulls it down", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await goToApp(page);
  for (const c of CASES.filter((x) => x.chord)) {
    await c.open(page);
    const dialog = c.dialog(page);
    await expect(dialog).toBeVisible();
    await expect.poll(() => sheetBox(dialog)).toEqual(SHEET());
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    // The veil above the sheet closes it.
    await page.mouse.click(180, 8);
    await expect(dialog).toHaveCount(0);
    // A short pull settles back, a long one closes.
    await c.open(page);
    await expect.poll(() => sheetBox(dialog)).toEqual(SHEET());
    await pull(dialog, 40);
    // Settled: the gesture has handed its inline styles back.
    await expect.poll(() => dialog.evaluate((el) => (el as HTMLElement).style.transform)).toBe("");
    expect(await sheetBox(dialog)).toEqual(SHEET());
    await pull(dialog, 640);
    await expect(dialog).toHaveCount(0);
  }
});

test("DIALOG-01e: the field over the page and the search in the files keep their width", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expect(row(page)).toBeVisible({ timeout: 15_000 });
  const palettes = [
    { chord: "Meta+k", card: page.getByTestId("command-palette").locator(".native-occlude"), width: 712 },
    { chord: "Meta+Shift+f", card: page.getByTestId("file-search").getByRole("dialog"), width: 560 },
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

test("DIALOG-01d: a chat's settings on the phone, with something to lose", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await goToApp(page);
  await openTopicOnPhone(page);
  await page.getByTestId("mobile-pane-title-text").dispatchEvent("contextmenu");
  await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
  const dialog = page.getByRole("dialog", { name: `Impostazioni di ${NAME}` });
  await expect(dialog).toBeVisible();
  await expect.poll(() => sheetBox(dialog)).toEqual(SHEET());
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  if (process.env.DIALOG_SHOTS) await page.screenshot({ path: `${process.env.DIALOG_SHOTS}/impostazioni-375.png` });
  await dialog.getByRole("textbox").first().fill("Contratto rivisto");
  // Pulled away it asks first, and staying puts the sheet back.
  await pull(dialog, 640);
  const question = page.getByRole("dialog", { name: "Ci sono modifiche non salvate." });
  await expect(question).toBeVisible();
  await question.getByRole("button", { name: "Annulla" }).click();
  await expect(question).toHaveCount(0);
  await expect.poll(() => sheetBox(dialog)).toEqual(SHEET());
});
