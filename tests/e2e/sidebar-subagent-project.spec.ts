/**
 * E2E: a project created by a sub-agent of an agent's chat is in the column,
 * with no tab and no pin. The real link (a `subagents` row under a chat in an
 * agent's folder) and the agent's own door, `POST …/create-project`.
 *
 * Its tab, once opened, stays across a reload, with the parent there and archived.
 *
 * @covers TOPIC-LISTED-01
 * @covers TOPIC-LISTED-02
 */
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ deviceScaleFactor: 2 });

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** The sqlite3 CLI, as the other specs do: CI's Node has no `node:sqlite`. */
const sql = (statement: string) => execFileSync("sqlite3", [join(E2E_DATA_DIR, "topics.db"), statement]).toString().trim();

test("a project a sub-agent creates is in the column, with no tab and no pin", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "TOPIC-LISTED-01" });
  const parent = await createTopic(request, "Jarvis");
  const child = await createTopic(request, "Render 3D che stupisce");
  const keyOf = (id: string) => sql(`SELECT session_key FROM topics WHERE id = ${quote(id)}`);
  let projectPath = "";
  try {
    // An agent's home is not a folder a client may set, so it is written as the bridge leaves it.
    sql(`UPDATE topics SET project_path = ${quote(join(E2E_DATA_DIR, ".home/.topics/agents/jarvis"))} WHERE id = ${quote(parent.id)}`);
    sql(`INSERT INTO subagents (id, parent_session_key, name, cwd, state, created_at, runtime, session_key)
         VALUES (${quote(child.id)}, ${quote(keyOf(parent.id))}, 'child', '/tmp', 'stopped', ${quote(new Date().toISOString())}, 'topics', ${quote(keyOf(child.id))})`);
    const projectName = "Oscilloscopio";
    const res = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(keyOf(child.id))}/create-project`, {
      data: { name: projectName },
      ignoreHTTPSErrors: true,
    });
    expect(res.ok()).toBe(true);
    projectPath = ((await res.json()) as { projectPath: string }).projectPath;

    await resetPaneStore(request, []);
    await goToApp(page);
    const toggle = page.getByTestId(`project-toggle-${projectName}`);
    const childRow = page.getByRole("treeitem", { name: new RegExp(child.name) }).first();
    const shows = async () => {
      await expect(toggle).toBeVisible({ timeout: 15_000 });
      const expand = page.getByRole("button", { name: `Expand ${projectName}` });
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
    // The layout is saved on a debounce: reload only once the server holds the tab.
    await expect.poll(() => sql(`SELECT count(*) FROM ui_state WHERE value LIKE '%openChatTopicIds%${child.id}%'`), { timeout: 15_000 }).not.toBe("0");
    await page.reload();
    await staysOpen();
    // The case that lost it: the mark gone and the parent archived, only the tab is left.
    sql(`UPDATE topics SET listed = 0 WHERE id = ${quote(child.id)}`);
    sql(`UPDATE topics SET archived = 1, project_path = NULL WHERE id = ${quote(parent.id)}`);
    await page.reload();
    await staysOpen();
    await expect(page.getByTestId("chat-skeleton")).toHaveCount(0, { timeout: 15_000 });
    await page.mouse.move(900, 400); // off the row, so its tooltip is not in the picture
    await page.screenshot({ path: test.info().outputPath("subagent-tab-after-reload.png") });
  } finally {
    await deleteTopic(request, child.id).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
    if (projectPath) rmSync(projectPath, { recursive: true, force: true });
  }
});
