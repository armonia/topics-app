/**
 * A git worktree is never a project in the sidebar: not through its chats, not
 * through a project tab left open on it, not through a pin, not once its folder
 * is deleted. The tab open on the worktree becomes the project's tab.
 *
 * @covers WORKTREE-STD-05
 */
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, seedTopicIntoSidebar } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { projectPanesKey } from "../../shared/project-keys";

hermetic(test);

let base = "";
const chats: string[] = [];
let projectIds: string[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });

function repoWithWorktree(repo: string, worktree: string): void {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  git(repo, "worktree", "add", "-q", "-b", "work", worktree);
}

test.beforeAll(async ({ request }) => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "e2e-wtproj-")));
  const app = join(base, "topics-app");
  const tracker = join(base, "arm-tracker");
  const parchment = join(base, ".claude-trees", "honest-parchment");
  const camera = join(base, ".claude-trees", "camera");
  repoWithWorktree(app, parchment);
  repoWithWorktree(tracker, camera);
  for (const [name, path] of [["topics-app", app], ["arm-tracker", tracker]]) {
    const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, path }, ignoreHTTPSErrors: true });
    expect(res.ok()).toBeTruthy();
    projectIds.push(((await res.json()) as { id: string }).id);
  }
  chats.push((await createTopic(request, "Parchment chat", { projectPath: parchment })).id);
  chats.push((await createTopic(request, "Camera chat", { projectPath: camera })).id);
  // The two sources that skipped the grouping: an open project tab and a pin.
  await seedTopicIntoSidebar(request, `project:${encodeURIComponent(parchment)}`);
  await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
    data: { pinnedItems: [`project:${camera}`] }, ignoreHTTPSErrors: true,
  });
});

test.afterAll(async ({ request }) => {
  for (const id of chats) await request.delete(`${E2E_BASE}/api/topics/${id}`, { ignoreHTTPSErrors: true });
  for (const id of projectIds) await request.delete(`${E2E_BASE}/api/projects/${id}`, { ignoreHTTPSErrors: true });
  projectIds = [];
  await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { pinnedItems: [] }, ignoreHTTPSErrors: true });
  rmSync(base, { recursive: true, force: true });
});

test("worktrees sit under their project, whatever named them", async ({ page }) => {
  // The tab the person left open inside the worktree's window, saved under the folder.
  await page.addInitScript(([key, value]) => {
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "seeded");
    localStorage.setItem(key, value);
  }, [projectPanesKey(join(base, ".claude-trees", "honest-parchment")), JSON.stringify({ nonChatPanes: [], openChatTopicIds: [chats[0]] })] as const);
  await goToApp(page);
  const sidebar = page.locator('[aria-label="Topics sidebar"]');
  await expect(sidebar).toContainText("topics-app");
  await expect(sidebar).toContainText("arm-tracker");
  await expect.poll(async () => sidebar.locator('[data-testid^="project-toggle-"]').allInnerTexts().then((t) => t.join(" ")))
    .not.toMatch(/honest-parchment|camera/);
  // The tab that was open on the worktree is the project's now.
  await expect(page.locator(`[data-pane-id="project:${encodeURIComponent(join(base, "topics-app"))}"]`).first()).toBeVisible();
  await expect(page.locator(`[data-pane-id="project:${encodeURIComponent(join(base, ".claude-trees", "honest-parchment"))}"]`)).toHaveCount(0);
  // Its chat came along, with the folder sign on its row.
  const row = sidebar.getByRole("treeitem", { name: "Parchment chat" });
  await expect(row).toBeVisible();
  await expect(row.locator("[data-worktree-chip]")).toContainText("honest-parchment");
  if (process.env.WORKTREE_SHOT) await page.screenshot({ path: process.env.WORKTREE_SHOT });
});
