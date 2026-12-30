/**
 * NEWTAB-ARC-06: the letter after ⌘T is in the new field, wherever ⌘T was pressed.
 *
 * It used to be a race: three tasks of the page ran between the chord and the
 * caret, and a key that fell among them was written where the person had been,
 * in a chat's message too. Here the letter is written as soon as the app has
 * dealt with the chord, before any other task: what is measured is where the
 * caret is, and not how fast this machine is.
 *
 * @covers NEWTAB-ARC-06
 */
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { goToApp } from "./helpers";
import {
  closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore, resetProjectPanes,
  seedProjectInnerPanes, seedProjectPane,
} from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { hermetic } from "./fixtures/hermetic";
import { bringTabForward } from "./helpers/tab-front";

hermetic(test);

let tmpDir = "";
let projectTopic = "";
let freeChat = "";

test.beforeAll(async ({ request }) => {
  tmpDir = canonicalTmpDir("e2e-next-letter");
  mkdirSync(tmpDir, { recursive: true });
  writeFileSync(`${tmpDir}/GUIDE.md`, "# The guide\n");
  projectTopic = (await createTopic(request, `E2E-NextLetter-${Date.now()}`, { projectPath: tmpDir })).id;
  freeChat = (await createTopic(request, `E2E-NextLetterFree-${Date.now()}`)).id;
});
test.afterAll(async ({ request }) => {
  await closeAllBrowserContexts(request);
  for (const id of [projectTopic, freeChat]) if (id) await deleteTopic(request, id).catch(() => {});
  if (tmpDir) removeTmpDir(tmpDir);
});

const field = (page: Page) => page.locator('[data-testid="browser-new-tab-input"]:visible');
const tabs = (page: Page) => page.locator('[data-testid^="pane-tab-"][data-pane-id^="browser:"]:visible');

/** The chord, pressed for real, then one letter in the same breath. */
async function chordThenLetter(page: Page, key: string) {
  await page.evaluate(() => {
    const had = document.activeElement as HTMLTextAreaElement | null;
    const before = had?.value;
    (window as unknown as { afterChord: Promise<unknown> }).afterChord = new Promise((resolve) => {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Meta") return;
        window.removeEventListener("keydown", onKey);
        // Without this the app's own listener might not have run yet.
        const handled = e.defaultPrevented;
        queueMicrotask(() => {
          document.execCommand("insertText", false, "s");
          const now = document.activeElement as HTMLTextAreaElement | null;
          resolve({ handled, isAnotherField: now !== had, testId: now?.dataset.testid, value: now?.value, leftAsItWas: had?.value === before });
        });
      };
      window.addEventListener("keydown", onKey);
    });
  });
  await page.keyboard.press(`Meta+${key}`);
  return page.evaluate(() => (window as unknown as { afterChord: Promise<unknown> }).afterChord);
}
const IN_THE_NEW_FIELD = { handled: true, isAnotherField: true, testId: "browser-new-tab-input", value: "s", leftAsItWas: true };

/** One chord, one tab, and the rest of the word follows the first letter. */
async function expectWholeWord(page: Page, key: string) {
  const had = await tabs(page).count();
  expect(await chordThenLetter(page, key)).toEqual(IN_THE_NEW_FIELD);
  await page.keyboard.type("traight away");
  await expect(field(page)).toHaveValue("straight away");
  await expect(tabs(page)).toHaveCount(had + 1);
}

for (const key of ["t", "n"]) {
  test(`⌘${key.toUpperCase()} from a chat, and from the new tab it opened`, async ({ page, request }) => {
    await resetPaneStore(request, [freeChat]);
    await goToApp(page);
    const message = page.locator('[role="main"] [data-testid="chat-message-input"]:visible');
    await message.click();
    await page.keyboard.type("half a message");
    await expectWholeWord(page, key);
    await expectWholeWord(page, key);
    await page.locator(`[data-testid^="pane-tab-"][data-pane-id="${freeChat}"]:visible`).first().click();
    await expect(message, "nothing was written in the message").toHaveValue("half a message");
  });

  test(`⌘${key.toUpperCase()} in a project`, async ({ page, request }) => {
    const blank = `browser:next-letter-${Date.now()}`;
    await resetPaneStore(request, []);
    await resetProjectPanes(request, tmpDir);
    await seedProjectInnerPanes(request, tmpDir, [{ id: blank, type: "browser", title: "Browser" }]);
    await seedProjectPane(request, tmpDir);
    await goToApp(page);
    await bringTabForward(page.locator(`[data-pane-id="project:${encodeURIComponent(tmpDir)}"]`));
    await field(page).click({ timeout: 15_000 });
    await expectWholeWord(page, key);
  });
}

test("the field that waits for the page's code takes the letter too", async ({ page, request }) => {
  let release!: () => void;
  const held = new Promise<void>((ok) => { release = ok; });
  await page.route("**/assets/NewTabPage-*.js", async (route) => { await held; await route.continue(); });
  await resetPaneStore(request, [freeChat]);
  await goToApp(page);
  await page.locator('[role="main"] [data-testid="chat-message-input"]:visible').click();
  expect(await chordThenLetter(page, "t")).toEqual(IN_THE_NEW_FIELD);
  await expect(page.getByTestId("new-tab-loading")).toBeVisible();
  release();
  await expect(page.getByTestId("browser-new-tab")).toBeVisible({ timeout: 15_000 });
  await page.keyboard.type("traight away");
  await expect(field(page)).toHaveValue("straight away");
});
