/**
 * What a dialog must not lose: the sentence that says a save failed, and the
 * words written in a form that a flick, Escape or the veil would throw away.
 *
 * @covers DIALOG-01
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { cleanupAll, createTopic, resetPaneStore } from "./helpers/api-fixtures";
import { goToApp } from "./helpers";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { openNotices } from "./helpers/system-notice";

hermetic(test);

const NAME = "Rivedere il contratto di fornitura";
const topics: string[] = [];

test.beforeAll(async ({ request }) => { topics.push((await createTopic(request, NAME)).id); });
test.afterAll(async ({ request }) => { await cleanupAll(request, { topics }); });
test.beforeEach(async ({ request }) => {
  test.info().annotations.push({ type: "spec", description: "DIALOG-01" });
  await resetPaneStore(request, topics);
});

const shot = async (page: Page, name: string) => {
  if (process.env.DIALOG_SHOTS) await page.screenshot({ path: `${process.env.DIALOG_SHOTS}/${name}.png` });
};
const settingsDialog = (page: Page) => page.getByRole("dialog", { name: `Impostazioni di ${NAME}` });
const newChat = (page: Page) => page.getByRole("dialog", { name: "Nuova chat" });
const question = (page: Page) => page.getByRole("dialog", { name: "Ci sono modifiche non salvate." });

async function openSettings(page: Page, width: number) {
  await page.setViewportSize({ width, height: 812 });
  await goToApp(page);
  if (width < 768) {
    await page.getByRole("treeitem", { name: NAME }).click();
    await page.getByTestId("mobile-pane-title-text").dispatchEvent("contextmenu");
  } else {
    await page.getByTestId(`pane-tab-${topics[0]}`).click({ button: "right" });
  }
  await page.getByTestId("tab-sheet").getByRole("menuitem", { name: "Impostazioni della chat" }).click();
  await expect(settingsDialog(page)).toBeVisible();
}

/** Drawn on top at its centre: `toBeVisible` is true under a veil too. */
const onTop = (el: Locator) => el.evaluate((node) => {
  const r = node.getBoundingClientRect();
  return node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
});

/** A finger that throws the sheet down: short, and still moving when it lifts. */
async function flick(sheet: Locator) {
  await sheet.evaluate(async (el) => {
    const x = innerWidth / 2;
    const y0 = el.getBoundingClientRect().top + 24;
    const target = document.elementFromPoint(x, y0) ?? el;
    // The gesture's own clock, 16 ms a frame: on a slow machine real frames would turn the flick into a slow pull.
    const t0 = performance.now();
    const fire = (type: string, y: number, frame: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      const touch = { target, clientX: x, clientY: y, identifier: 1 };
      Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : [touch] });
      Object.defineProperty(e, "changedTouches", { value: [touch] });
      Object.defineProperty(e, "timeStamp", { value: t0 + frame * 16 });
      target.dispatchEvent(e);
    };
    fire("touchstart", y0, 0);
    for (let i = 1; i <= 6; i++) {
      fire("touchmove", y0 + i * 20, i);
      await new Promise((r) => requestAnimationFrame(r));
    }
    fire("touchend", y0 + 120, 7);
  });
}

/** From here the server refuses every change to the topic. */
const refuseChanges = (page: Page) => page.route(`**/api/topics/${topics[0]}`, (r) =>
  r.request().method() === "GET" ? r.fallback() : r.fulfill({ status: 500, json: { error: "no" } }));

/** Read, not just present: over the dialog, and its own button takes the press. */
async function readAndClose(notice: Locator) {
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCSS("opacity", "1");
  expect(await onTop(notice), "the notice is drawn over the dialog").toBe(true);
  const close = notice.getByRole("button");
  expect(await onTop(close)).toBe(true);
  await close.click({ timeout: 2000 });
  await expect(notice).toHaveCount(0);
}

for (const width of [1440, 375]) {
  test(`DIALOG-01g: a save that fails says so over the settings, at ${width}`, async ({ page }) => {
    await openSettings(page, width);
    await refuseChanges(page);
    const dialog = settingsDialog(page);
    await dialog.getByRole("textbox").first().fill("Contratto rivisto");
    await dialog.getByRole("button", { name: "Salva", exact: true }).click();
    const notice = page.getByTestId("toast").filter({ hasText: "Non riesco a salvare" });
    await expect(notice).toHaveCSS("opacity", "1");
    await shot(page, `errore-${width}`);
    await readAndClose(notice);
    await expect(dialog, "closing the notice leaves the dialog where it is").toBeVisible();
    await expect(dialog.getByRole("textbox").first()).toHaveValue("Contratto rivisto");
  });
}

test("DIALOG-01h: on the phone a flick asks before it throws a new chat away", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await goToApp(page);
  const dialog = newChat(page);
  const still = () => dialog.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { bottom: r.bottom, moved: (el as HTMLElement).style.transform };
  });

  // Nothing written: nothing to ask.
  await page.keyboard.press("Meta+Shift+n");
  await expect.poll(still).toEqual({ bottom: 812, moved: "" });
  await flick(dialog);
  await expect(dialog).toHaveCount(0);
  await expect(question(page)).toHaveCount(0);

  await page.keyboard.press("Meta+Shift+n");
  const name = dialog.getByPlaceholder(/./).first();
  const message = dialog.locator("textarea");
  await name.fill("Rinnovo fornitori");
  await message.fill("Confronta le tre offerte e dimmi quale conviene");
  await expect.poll(still).toEqual({ bottom: 812, moved: "" });
  await flick(dialog);
  await expect(question(page)).toBeVisible();
  await shot(page, "strappo-375");
  await question(page).getByRole("button", { name: "Annulla" }).click();
  await expect(question(page)).toHaveCount(0);
  await expect.poll(still).toEqual({ bottom: 812, moved: "" });
  await expect(name).toHaveValue("Rinnovo fornitori");
  await expect(message).toHaveValue("Confronta le tre offerte e dimmi quale conviene");

  await flick(dialog);
  await question(page).getByRole("button", { name: "Scarta" }).click();
  await expect(dialog).toHaveCount(0);
});

test("DIALOG-01i: Escape, the veil, the close button and Cancel ask the same question", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await goToApp(page);
  await expect(page.getByRole("treeitem", { name: NAME })).toBeVisible({ timeout: 15_000 });
  const dialog = newChat(page);
  await page.keyboard.press("Meta+Shift+n");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog, "empty, it just closes").toHaveCount(0);

  await page.keyboard.press("Meta+Shift+n");
  await dialog.locator("textarea").fill("Confronta le tre offerte");
  const ways: [string, () => Promise<void>][] = [
    ["Escape", () => page.keyboard.press("Escape")],
    ["the veil", () => page.mouse.click(20, 450)],
    ["the close button", () => dialog.getByRole("button", { name: "Chiudi" }).click()],
    ["Cancel", () => dialog.getByRole("button", { name: "Annulla" }).click()],
  ];
  for (const [way, close] of ways) {
    await close();
    await expect(question(page), way).toBeVisible();
    if (way === "Escape") await shot(page, "strappo-1440");
    await page.keyboard.press("Escape");
    await expect(question(page), way).toHaveCount(0);
    await expect(dialog.locator("textarea"), way).toHaveValue("Confronta le tre offerte");
  }
});

test("DIALOG-01j: a group of choices is one stop of Tab, with the arrows inside", async ({ page }) => {
  await openSettings(page, 1440);
  const dialog = settingsDialog(page);
  const group = dialog.getByRole("radiogroup").first();
  const chosen = group.getByRole("radio", { checked: true });
  await chosen.focus();
  await page.keyboard.press("Tab");
  expect(await group.evaluate((el) => el.contains(document.activeElement)), "Tab leaves the group").toBe(false);
  await page.keyboard.press("Shift+Tab");
  await expect(chosen, "and comes back on the chosen one").toBeFocused();
  await page.keyboard.press("ArrowDown");
  const next = group.getByRole("radio").nth(1);
  await expect(next).toBeFocused();
  await expect(next).toBeChecked();
});

test("DIALOG-01k: the close button says its name, over the dialog", async ({ page }) => {
  await openSettings(page, 1440);
  await settingsDialog(page).getByRole("button", { name: "Chiudi" }).hover();
  const tip = page.getByTestId("app-tooltip");
  await expect(tip).toHaveText("Chiudi");
  await expect.poll(() => tip.evaluate((el) => {
    // A hint lets the pointer through: it has to be asked where it is drawn.
    (el as HTMLElement).style.pointerEvents = "auto";
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })).toBe(true);
});

test("DIALOG-01l: an unlink that fails says so over the settings, and the project comes back", async ({ page }) => {
  await openSettings(page, 1440);
  await refuseChanges(page);
  const dialog = settingsDialog(page);
  const path = dialog.getByPlaceholder("/Users/you/projects/my-project");
  await path.fill("/tmp/contratti");
  await dialog.getByRole("button", { name: "Scollega" }).click();
  await readAndClose(page.getByTestId("toast").filter({ hasText: "Non riesco a scollegare il progetto" }));
  await expect(path).toHaveValue("/tmp/contratti");
  await expect(dialog).toBeVisible();
});

test("DIALOG-01m: the signing key starts off the close button, and a code being typed is not thrown away", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // 91 bytes: not a Secure Enclave key, so it is the code that registers it and not the phone.
  await fakeTauriShell(page, (key: string) => (cmd: string) => {
    if (cmd === "person_key_status") return { state: "ok", remedy: null, managed: false };
    if (cmd === "person_public_key") return key;
    return null;
  }, Buffer.alloc(91, 7).toString("base64"));
  await page.route("**/api/person-key", (r) => r.request().method() === "GET"
    ? r.fulfill({ json: { enrolled: false, fingerprint: null, codeChannel: true } })
    : r.fulfill({ status: 403, json: { error: "it wants the code" } }));
  await page.route("**/api/person-key/code", (r) => r.fulfill({ json: { sent: true } }));
  await page.route("**/api/app-settings", (r) => r.request().method() === "PUT"
    ? r.fulfill({ status: 403, json: { error: "only the person", code: "person_only" } }) : r.fallback());
  await goToApp(page);
  // Offered after a refused gesture of the person.
  await expect(async () => {
    await page.evaluate(() => fetch("/api/app-settings", { method: "PUT", body: "{}", personGesture: true } as RequestInit).then((r) => r.status));
    await expect(page.getByTestId("person-key-notice")).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await openNotices(page);
  await page.getByTestId("person-key-action").click();

  const dialog = page.getByRole("dialog", { name: "Serve un codice" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("person-key-close"), "the focus is on an answer").toBeFocused();
  await page.getByTestId("person-key-send-code").click();
  const code = dialog.getByLabel("Codice a 6 cifre");
  await code.fill("4821");
  await page.keyboard.press("Escape");
  await expect(question(page)).toBeVisible();
  await question(page).getByRole("button", { name: "Annulla" }).click();
  await expect(code, "the digits are still there").toHaveValue("4821");

  // Emptied, there is nothing to ask.
  await code.fill("");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(question(page)).toHaveCount(0);
});
