/**
 * The files a message names have the card of the tool rows: the first lines of
 * a text, the picture of an image, «gone» for a deleted file, nothing from a
 * protected folder. It waits before opening, answers the keyboard and a held
 * finger, and its two buttons open the tab and select the file in the tree.
 *
 * @covers CHAT-USAB-19
 */
import { expect, type Page } from "@playwright/test";
import { projectPanesKey } from "../../shared/project-keys";
import { goToApp } from "./helpers";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FileExplorerPage } from "./fixtures/file-explorer.fixture";
import { test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { longPress } from "./helpers/long-press";
import { bandedPng } from "./helpers/png-fixture";
import { seedMessage } from "./helpers/seed-messages";
import { shoot } from "./helpers/visual-proof";

hermetic(test);

const MESSAGE = [
  "Ho sistemato `src/app.ts` e rifatto la schermata docs/shot.png.",
  "Il vecchio [appunto](docs/gone.txt) non serve più, e Trip.photoslibrary/data.txt resta dov'è.",
].join("\n\n");

test.describe("The card of a file named in a message", () => {
  let dir: string;
  let topicId: string;

  test.beforeEach(async ({ page, request }) => {
    dir = canonicalTmpDir("e2e-file-hover");
    for (const sub of ["src", "docs", "Trip.photoslibrary"]) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, "src/app.ts"), "export const answer = 42;\nexport const name = 'topics';\n");
    writeFileSync(join(dir, "docs/shot.png"), bandedPng(320, 200));
    writeFileSync(join(dir, "Trip.photoslibrary/data.txt"), "PRIVATE-PHOTO-DATA\n");
    const topic = await createTopic(request, `file-hover-${Date.now()}`, { projectPath: dir, provider: "claude-code" });
    topicId = topic.id;
    const sessionKey = `topic:${topic.id.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "user", content: "cosa hai cambiato?" });
    await seedMessage(request, { sessionKey, role: "assistant", content: MESSAGE, model: "claude-sonnet-4-5" });
    // The project's window with its chat already in front.
    await resetPaneStore(request, []);
    await resetProjectPanes(request, dir);
    await seedProjectPane(request, dir);
    const layout = await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(dir)}`, {
      data: { nonChatPanes: [], openChatTopicIds: [topicId], activeChatTopicId: topicId },
    });
    expect(layout.ok()).toBeTruthy();
    await goToApp(page);
  });

  test.afterEach(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    if (dir) removeTmpDir(dir);
  });

  const ref = (page: Page, text: string) => page.getByTestId("file-path-preview").filter({ hasText: text, visible: true });
  const card = (page: Page) => page.getByTestId("file-preview-card").filter({ visible: true });
  /** Off the path and off the card: the card closes. */
  const leave = async (page: Page) => {
    await page.mouse.move(2, 2);
    await expect(card(page)).toHaveCount(0);
  };

  test("four files, four answers, after a short wait", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-USAB-19" });
    await expect(ref(page, "src/app.ts")).toBeVisible({ timeout: 15_000 });

    // The wait is measured in the page: a loaded machine only makes it longer.
    await page.evaluate(() => {
      const w = window as unknown as { __enteredAt?: number; __openedAt?: number };
      document.addEventListener("mouseover", (e) => {
        if ((e.target as Element).closest('[data-testid="file-path-preview"]')) w.__enteredAt ??= performance.now();
      }, true);
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="file-preview-card"]')) w.__openedAt ??= performance.now();
      }).observe(document.body, { childList: true, subtree: true });
    });
    await ref(page, "src/app.ts").hover();
    await expect(card(page)).toHaveAttribute("data-state", "text");
    const waited = await page.evaluate(() => {
      const w = window as unknown as { __enteredAt: number; __openedAt: number };
      return w.__openedAt - w.__enteredAt;
    });
    expect(waited).toBeGreaterThanOrEqual(300);
    await expect(card(page)).toContainText("export const answer = 42;");
    // The pointer can travel into the card; leaving the card closes it.
    await card(page).getByTestId("file-preview-folder").hover();
    await expect(card(page)).toHaveCount(1);
    await leave(page);

    await ref(page, "docs/shot.png").hover();
    await expect(card(page)).toHaveAttribute("data-state", "picture");
    const picture = card(page).getByTestId("file-preview-image");
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(320);
    await leave(page);

    await ref(page, "appunto").hover();
    await expect(card(page)).toHaveAttribute("data-state", "missing");
    await expect(card(page)).toContainText(/non c'è più|not there any more/);
    await expect(card(page).getByTestId("file-preview-open")).toHaveCount(0);
    await leave(page);

    await ref(page, "Trip.photoslibrary/data.txt").hover();
    await expect(card(page)).toHaveAttribute("data-state", "protected");
    await expect(card(page)).toContainText(/Cartella protetta|Protected folder/);
    await expect(card(page)).not.toContainText("PRIVATE-PHOTO-DATA");
  });

  test("the keyboard opens it, and its buttons select the file and open its tab", async ({ page }) => {
    const fileExplorerPage = new FileExplorerPage(page);
    test.info().annotations.push({ type: "spec", description: "CHAT-USAB-19" });
    const path = ref(page, "src/app.ts");
    await expect(path).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Shift");
    await path.focus();
    await expect(card(page)).toHaveAttribute("data-state", "text");
    await page.keyboard.press("Escape");
    await expect(card(page)).toHaveCount(0);

    // Enter puts the focus on the first button of the card, «Open»; Tab reaches the folder.
    await page.keyboard.press("Enter");
    await expect(card(page).getByTestId("file-preview-open")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(card(page).getByTestId("file-preview-folder")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(fileExplorerPage.fileTree.locator(`[data-path="${join(dir, "src/app.ts")}"]`)).toHaveAttribute("aria-selected", "true");

    await path.hover();
    await card(page).getByTestId("file-preview-open").click();
    // Its name is its tab's; the bar beside says the folders only (CHROME-UNDER-04).
    await expect(page.locator('[data-testid="pane-tab"][aria-selected="true"]').filter({ hasText: "app.ts" })).toBeVisible({ timeout: 15_000 });
  });

  test("on a phone a held finger opens the same card", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-USAB-19" });
    await expect(ref(page, "src/app.ts")).toBeVisible({ timeout: 15_000 });
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(ref(page, "src/app.ts")).toBeVisible();
    const selector = '[data-testid="file-path-preview"]:has-text("src/app.ts") >> visible=true';
    await longPress(page, selector, { until: card(page) });
    await expect(card(page)).toHaveAttribute("data-state", "text");
    await expect(card(page)).toContainText("export const answer = 42;");
    await expect(card(page).getByTestId("file-preview-open")).toBeVisible();
    await expect(card(page).getByTestId("file-preview-folder")).toBeVisible();
    // A touch elsewhere closes it.
    await page.getByTestId("chat-message").filter({ visible: true }).first().click({ position: { x: 4, y: 4 } });
    await expect(card(page)).toHaveCount(0);
  });

  // Written out whole: the board picks the card's preview among the CI shots by
  // finding the file name, without its width, in the source of the spec.
  const SHOTS = {
    light: { text: "file-hover-text-light", picture: "file-hover-picture-light" },
    dark: { text: "file-hover-text-dark", picture: "file-hover-picture-dark" },
  } as const;

  for (const theme of ["light", "dark"] as const) {
    test(`the card at four widths, ${theme}`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-USAB-19" });
      await page.emulateMedia({ colorScheme: theme });
      for (const [stem, text, state] of [[SHOTS[theme].text, "src/app.ts", "text"], [SHOTS[theme].picture, "docs/shot.png", "picture"]] as const) {
        await page.setViewportSize({ width: 1440, height: 900 });
        const open = async () => {
          await page.mouse.move(2, 2);
          await ref(page, text).hover();
          await expect(card(page)).toHaveAttribute("data-state", state);
        };
        await open();
        await shoot(page, stem, card(page), open);
        await page.mouse.move(2, 2);
      }
    });
  }
});
