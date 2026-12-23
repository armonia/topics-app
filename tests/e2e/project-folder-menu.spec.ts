/**
 * The project's folder in the system file manager, from its right-click menu.
 * The server's answer is faked here: a test never opens a Finder window. The
 * command itself is pinned in `server/lib/file-manager.test.ts`.
 *
 * @covers FILE-31
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT" });

const ROOT = canonicalTmpDir("e2e-project-folder");
const NAME = "sito-armonia";
const PROJECT = join(ROOT, NAME);
let topicId = "";

test.beforeAll(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  topicId = (await createTopic(request, "Rifinire la landing", { projectPath: PROJECT })).id;
});
test.afterAll(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(ROOT);
});

async function catchReveals(page: Page, status = 200) {
  const asked: Array<{ path: string; action?: string }> = [];
  await page.route("**/api/files/reveal", async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(status === 200 ? { ok: true } : { error: "Path not found" }) });
  });
  return asked;
}

async function openMenu(page: Page) {
  await goToApp(page);
  const row = projectRow(page, new RegExp(NAME));
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click({ button: "right" });
  await expect(page.getByTestId("project-share")).toBeVisible();
}

/** The desktop shell on a given system: the entry's name follows `navigator.platform`. */
const desktopOn = (page: Page, platform: string) => fakeTauriShell(page, (value) => {
  Object.defineProperty(navigator, "platform", { get: () => value });
  return () => null;
}, platform);

const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `${name}.png`) });
};

for (const width of [768, 1440, 3440]) {
  test(`the desktop app opens and reveals the project's folder, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await desktopOn(page, "MacIntel");
    const asked = await catchReveals(page);
    await openMenu(page);
    await expect(page.getByRole("menuitem").first()).toHaveText("Apri cartella");
    await expect(page.getByTestId("project-reveal")).toHaveText("Mostra nel Finder");
    await shot(page, `menu-${width}`);
    await page.getByTestId("project-open-folder").click();
    await expect.poll(() => asked).toEqual([{ path: PROJECT, action: "open" }]);
    await projectRow(page, new RegExp(NAME)).click({ button: "right" });
    await page.getByTestId("project-reveal").click();
    await expect.poll(() => asked[1]).toEqual({ path: PROJECT, action: "reveal" });
  });
}

test("on Windows the entry names File Explorer", async ({ page }) => {
  await desktopOn(page, "Win32");
  await openMenu(page);
  await expect(page.getByTestId("project-reveal")).toHaveText("Mostra in Esplora file");
});

test("a folder that cannot be shown says so", async ({ page }) => {
  await desktopOn(page, "MacIntel");
  await catchReveals(page, 404);
  await openMenu(page);
  await page.getByTestId("project-open-folder").click();
  await expect(page.getByText(/Non sono riuscito a mostrarlo/)).toBeVisible();
});

for (const width of [375, 1440]) {
  test(`a web client is not offered the folder, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await openMenu(page);
    await expect(page.getByTestId("project-open-folder")).toHaveCount(0);
    await expect(page.getByTestId("project-reveal")).toHaveCount(0);
    await shot(page, `web-${width}`);
  });
}
