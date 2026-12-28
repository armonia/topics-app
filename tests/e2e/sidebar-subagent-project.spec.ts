/**
 * E2E: a project created by a sub-agent of an agent's chat is in the column,
 * with no tab and no pin. The real link (a `subagents` row under a chat in an
 * agent's folder) and the agent's own door, `POST …/create-project`.
 *
 * It arrives in a window already open, without a reload. Its tab, once opened,
 * stays across a reload, with the parent there and archived; so does the tab of
 * a sub-agent whose parent chat is alive but has no row of its own.
 *
 * @covers TOPIC-LISTED-01
 * @covers TOPIC-LISTED-02
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { createTopic, deleteTopic, resetPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { seedMessage } from "./helpers/seed-messages";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ deviceScaleFactor: 2, viewport: { width: 1440, height: 900 } });

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** The sqlite3 CLI, as the other specs do: CI's Node has no `node:sqlite`. */
const sql = (statement: string) => execFileSync("sqlite3", [join(E2E_DATA_DIR, "topics.db"), statement]).toString().trim();

const keyOf = (id: string) => sql(`SELECT session_key FROM topics WHERE id = ${quote(id)}`);
/** The row a spawn writes: `child` is a sub-agent of `parent`, its turn over. */
const makeChildOf = (child: string, parent: string) => sql(`INSERT INTO subagents (id, parent_session_key, name, cwd, state, created_at, runtime, session_key)
  VALUES (${quote(child)}, ${quote(keyOf(parent))}, 'child', '/tmp', 'stopped', ${quote(new Date().toISOString())}, 'topics', ${quote(keyOf(child))})`);
const REPLY = "The scene renders at 60 fps: the wave follows the microphone.";
const talk = async (request: APIRequestContext, id: string) => {
  await seedMessage(request, { sessionKey: keyOf(id), role: "user", content: "Build a 3D scene that follows the sound" });
  await seedMessage(request, { sessionKey: keyOf(id), role: "assistant", content: REPLY });
};
/** The layout is saved on a debounce: reload only once the server holds the tab. */
const tabSaved = (id: string) => expect.poll(() => sql(`SELECT count(*) FROM ui_state WHERE value LIKE '%openChatTopicIds%${id}%'`), { timeout: 15_000 }).not.toBe("0");
/** The picture is of a chat already read, with no tooltip over it. */
const shoot = async (page: Page, name: string) => {
  // The message itself: the sidebar's preview has the same words before the chat has loaded.
  await expect(page.getByTestId("chat-message").filter({ hasText: REPLY }).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("chat-skeleton")).toHaveCount(0, { timeout: 15_000 });
  if ((page.viewportSize()?.width ?? 0) >= 768) await page.mouse.move(900, 400);
  await page.screenshot({ path: test.info().outputPath(name), animations: "disabled" });
};

test("a project a sub-agent creates is in the column, with no tab and no pin", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TOPIC-LISTED-01" });
  const parent = await createTopic(request, "Jarvis");
  const child = await createTopic(request, "Render 3D che stupisce");
  let projectPath = "";
  try {
    // An agent's home is not a folder a client may set, so it is written as the bridge leaves it.
    sql(`UPDATE topics SET project_path = ${quote(join(E2E_DATA_DIR, ".home/.topics/agents/jarvis"))} WHERE id = ${quote(parent.id)}`);
    makeChildOf(child.id, parent.id);
    await talk(request, child.id);
    // The window is open before the project exists: the row has to arrive by itself.
    await resetPaneStore(request, []);
    await goToApp(page);
    const projectName = "Oscilloscopio";
    const res = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(keyOf(child.id))}/create-project`, {
      data: { name: projectName },
      ignoreHTTPSErrors: true,
    });
    expect(res.ok()).toBe(true);
    projectPath = ((await res.json()) as { projectPath: string }).projectPath;

    const toggle = page.getByTestId(`project-toggle-${projectName}`);
    const childRow = page.getByRole("treeitem", { name: new RegExp(child.name) }).first();
    const shows = async () => {
      await expect(toggle).toBeVisible({ timeout: 15_000 });
      const expand = page.getByRole("button", { name: `Espandi ${projectName}` });
      if (await expand.isVisible()) await expand.click();
      await expect(childRow).toBeVisible({ timeout: 15_000 });
      await expect(childRow).toHaveAttribute("data-tab-state", "closed");
    };
    await shows();
    await page.reload();
    await shows();
    await page.screenshot({ path: test.info().outputPath("subagent-project-sidebar.png") });

    test.info().annotations.push({ type: "spec", description: "TOPIC-LISTED-02" });
    await childRow.click();
    const childTab = page.locator(`[data-pane-id="chat:${child.id}"]`).first();
    const staysOpen = async () => {
      await expect(childRow).toHaveAttribute("data-tab-state", "open", { timeout: 15_000 });
      await expect(childTab).toBeVisible({ timeout: 15_000 });
    };
    await staysOpen();
    await tabSaved(child.id);
    await page.reload();
    await staysOpen();
    // The case that lost it: the mark gone and the parent archived, only the tab is left.
    sql(`UPDATE topics SET listed = 0 WHERE id = ${quote(child.id)}`);
    sql(`UPDATE topics SET archived = 1, project_path = NULL WHERE id = ${quote(parent.id)}`);
    await page.reload();
    await staysOpen();
    await shoot(page, "subagent-tab-after-reload-1440.png");
  } finally {
    await deleteTopic(request, child.id).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
    if (projectPath) rmSync(projectPath, { recursive: true, force: true });
  }
});

test("a sub-agent's tab stays across a reload when its living parent has no tab", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TOPIC-LISTED-02" });
  const projectPath = join(canonicalTmpRoot(), "oscilloscopio-web");
  mkdirSync(projectPath, { recursive: true });
  const parent = await createTopic(request, "Regia del progetto", { projectPath });
  const child = await createTopic(request, "Render 3D che stupisce", { projectPath });
  try {
    makeChildOf(child.id, parent.id);
    await talk(request, child.id);
    await resetPaneStore(request, []);
    await seedProjectPane(request, projectPath);
    await seedProjectInnerChats(request, projectPath, [child.id]);
    await goToApp(page);

    const childTab = page.locator(`[data-pane-id="chat:${child.id}"]`).first();
    const parentRow = page.getByRole("treeitem", { name: new RegExp(parent.name) }).first();
    const inPlace = async () => {
      await expect(childTab).toBeVisible({ timeout: 15_000 });
      await expect(parentRow).toBeVisible({ timeout: 15_000 });
    };
    await inPlace();
    await page.reload();
    await inPlace();
    // The parent's row holds the chat in its accordion.
    const accordion = page.getByTestId("subagents-accordion").first();
    if ((await accordion.getAttribute("aria-expanded")) !== "true") await accordion.click();
    await expect(page.getByRole("treeitem", { name: new RegExp(child.name) }).first()).toBeVisible();
    await shoot(page, "subagent-tab-living-parent-1440.png");

    // The same chat on a phone, where the column is a drawer.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await shoot(page, "subagent-chat-390.png");
    await page.locator('[data-testid="sidebar-toggle"]:visible, [data-testid="sidebar-reopen"]:visible').first().click();
    await expect(page.getByRole("treeitem", { name: new RegExp(child.name) }).first()).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath("subagent-row-390.png"), animations: "disabled" });
  } finally {
    await deleteTopic(request, child.id).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
    removeTmpDir(projectPath);
  }
});
