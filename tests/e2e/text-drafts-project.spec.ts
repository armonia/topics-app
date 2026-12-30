import { expect, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "fs";
import { basename, join } from "path";
import { test } from "./fixtures/chat.fixture";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { cleanupFileProject, seedFileProject, type FileProject } from "./helpers/file-project";
import { projectRowSelector } from "./fixtures/file-explorer.fixture";
import { projectPanesKey } from "../../shared/project-keys";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * Half a commit message and an unsaved edit in the "Files" tab are still there
 * after working on five other projects and after a reload (card f2a7df55).
 *
 * @covers TDRAFT-01
 * @covers WINDOW-08
 */
test.describe("Drafts of a project across other projects and a reload", () => {
  const projects: FileProject[] = [];

  test.beforeAll(async ({ request }) => {
    for (let i = 0; i < 6; i++) projects.push(await seedFileProject(request, `drafts-${i}`));
  });

  test.afterAll(async ({ request }) => {
    for (const project of projects) await cleanupFileProject(request, project);
  });

  const windowOf = (page: Page, project: FileProject) =>
    page.locator(`[data-testid="project-window"][data-project-path$="${basename(project.tmpDir)}"]`);

  async function show(page: Page, project: FileProject) {
    await page.locator(projectRowSelector(project.tmpDir)).first().click();
    await expect(windowOf(page, project)).toBeVisible({ timeout: 20_000 });
  }

  /** The sidebar's Git section is born closed; the label opens it, the branch name does not. */
  async function openGit(home: Locator) {
    const header = home.getByTestId("project-sidebar-git");
    await expect(header).toBeVisible({ timeout: 15_000 });
    if ((await header.getAttribute("aria-expanded")) !== "true") await header.getByText("Git", { exact: true }).click();
  }

  test("the commit message and the unsaved file are still there", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "WINDOW-08" });
    test.setTimeout(120_000);
    const [first, ...others] = projects;
    await resetPaneStore(request, []);
    for (const project of projects) {
      await seedProjectPane(request, project.tmpDir);
      await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(project.tmpDir)}`, {
        data: {
          nonChatPanes: project === first ? [{ id: "files:drafts", type: "files", title: "Files" }] : [],
          openChatTopicIds: [],
        },
      });
    }
    await goToApp(page);
    await show(page, first);

    const home = windowOf(page, first);
    const commit = home.getByTestId("commit-message-input").first();
    await openGit(home);
    await commit.fill("half a commit mess");

    // The sidebar tree comes first; the one of the "Files" tab is the last.
    const editor = home.getByTestId("editor-tabs").locator(".cm-content");
    // The tree draws before the editor's chunk: a click in between selects the row and opens nothing.
    await expect(home.getByTestId("editor-tabs").or(home.getByText("Scegli un file per vederne il contenuto")).first()).toBeVisible({ timeout: 15_000 });
    await home.getByTestId("file-tree").last().getByRole("treeitem", { name: /newfile\.txt/ }).click();
    await expect(editor).toContainText("new content", { timeout: 10_000 });
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("not saved yet");

    for (const project of others) await show(page, project);
    await show(page, first);
    await expect(commit).toHaveValue("half a commit mess");
    await expect(editor).toContainText("not saved yet");

    await page.reload();
    await show(page, first);
    await openGit(home);
    await expect(commit).toHaveValue("half a commit mess", { timeout: 15_000 });
    // The file comes back as a tab by itself, and the disk was never written.
    await expect(editor).toContainText("not saved yet", { timeout: 15_000 });
    expect(readFileSync(join(first.tmpDir, "newfile.txt"), "utf8")).toBe("new content\n");

    await editor.click();
    await page.keyboard.press("ControlOrMeta+s");
    await expect
      .poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("unsaved-text:"))))
      .toEqual([]);
  });
});
