/**
 * sidebar-project-folder.spec.ts: a project with merged folders of its own is a
 * folder in the sidebar. It lists its three projects (none with a chat), folds
 * with one click and remembers it, none of them sits on the first level, and a
 * project can be dragged out of it and back in.
 *
 * @covers TOPIC-FOLDER-01
 * @covers TOPIC-FOLDER-02
 */
import { test as base, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { setPins } from "./helpers/pinned-calendar-tile";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";
import { videoAt } from "./video-evidence";

const test = base;
hermetic(test);
test.use({ video: videoAt("on", { width: 1360, height: 860 }), viewport: { width: 1360, height: 860 } });

const STAMP = Date.now();
const ROOT = `${canonicalTmpRoot()}/e2e-folder-${STAMP}`;
const FOLDER = "e2e-folder-box";
const KIDS = ["e2e-folder-alpha", "e2e-folder-beta", "e2e-folder-gamma"];
const rowIds: Record<string, string> = {};
// The folder reads as its directory like any first-level row; its projects' directories are not called like them.
const pathOf = (name: string) => `${ROOT}/${name === FOLDER ? name : `${name}-dir`}`;

const exactly = (name: string) => new RegExp(`^${name}$`);
const member = (page: Page, name: string) => page.locator(`[data-folder-member="${name}"]`);
/** Every sidebar row of this name, wherever it sits: a second one would be on the first level. */
const anyRow = (page: Page, name: string) => page.getByTestId(`project-toggle-${name}`);

async function openSidebar(page: Page) {
  const section = page.getByRole("button", { name: /sezione Progetti/ });
  if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
  await expect(projectRow(page, exactly(FOLDER))).toBeVisible({ timeout: 15_000 });
}

test.describe("Project folder in the sidebar", () => {
  test.beforeAll(async ({ request }) => {
    for (const name of [FOLDER, ...KIDS]) {
      const path = pathOf(name);
      mkdirSync(path, { recursive: true });
      writeFileSync(`${path}/README.md`, `# ${name}\n`);
      const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
      expect(res.status(), await res.text()).toBe(201);
      rowIds[name] = ((await res.json()) as { id: string }).id;
    }
    for (const name of KIDS) {
      const res = await request.patch(`${E2E_BASE}/api/projects/${rowIds[name]}`, { data: { parentId: rowIds[FOLDER], mergeMode: "accorpa" } });
      expect(res.ok(), await res.text()).toBe(true);
    }
  });

  test.afterAll(async ({ request }) => {
    for (const name of [...KIDS, FOLDER]) await request.delete(`${E2E_BASE}/api/projects/${rowIds[name]}`).catch(() => {});
    removeTmpDir(ROOT);
  });

  test("TOPIC-FOLDER-01: lists its projects, folds, and remembers it", async ({ page }, testInfo) => {
    await resetPaneStore(page.request, []);
    await page.goto("/");
    await openSidebar(page);
    const chevron = page.getByTestId(`project-chevron-${FOLDER}`);
    for (const name of KIDS) await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await chevron.click();
    for (const name of KIDS) {
      await expect(member(page, name).getByTestId(`project-toggle-${name}`)).toBeVisible();
      await expect(anyRow(page, name)).toHaveCount(1);
    }
    await page.screenshot({ path: testInfo.outputPath("folder-open.png") });
    await page.reload();
    await openSidebar(page);
    for (const name of KIDS) await expect(member(page, name)).toBeVisible();
    await chevron.click();
    for (const name of KIDS) await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("folder-closed.png") });
  });

  test("TOPIC-FOLDER-02: a project is dragged out of the folder and back in", async ({ page }) => {
    const [name] = KIDS;
    await resetPaneStore(page.request, []);
    await page.goto("/");
    await openSidebar(page);
    const chevron = page.getByTestId(`project-chevron-${FOLDER}`);
    if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
    await expect(member(page, name!)).toBeVisible();

    await projectRow(page, exactly(name!)).dragTo(page.getByTestId("sidebar-nav-row"));
    await expect(member(page, name!)).toHaveCount(0, { timeout: 15_000 });
    // Outside the folder the row is a first-level one: still its registered name, not its directory.
    await expect(projectRow(page, exactly(name!))).toBeVisible();
    await expect(projectRow(page, exactly(`${name}-dir`))).toHaveCount(0);

    await projectRow(page, exactly(name!)).dragTo(projectRow(page, exactly(FOLDER)));
    await expect(member(page, name!)).toBeVisible({ timeout: 15_000 });
  });

  test("TOPIC-FOLDER-01b: a pinned folder stays open across a reload", async ({ page }) => {
    const key = `project:${pathOf(FOLDER)}`;
    await resetPaneStore(page.request, []);
    await setPins(page, [key]);
    try {
      await page.goto("/");
      const tile = page.locator(`[data-pinned-tile="${key}"]`);
      const inside = page.locator(`[data-pinned-expansion="${key}"] [data-folder-member]`);
      await tile.click();
      await expect(inside).toHaveCount(KIDS.length, { timeout: 15_000 });
      await page.reload();
      await expect(inside).toHaveCount(KIDS.length, { timeout: 15_000 });
      await tile.click();
      await expect(inside).toHaveCount(0);
      await page.reload();
      await expect(tile).toBeVisible({ timeout: 15_000 });
      await expect(inside).toHaveCount(0);
    } finally {
      await setPins(page, []);
    }
  });

  test("TOPIC-FOLDER-01c: a chat waiting inside the folder is among the waiting rows, listed and pinned", async ({ page, request }) => {
    const [kid] = KIDS;
    const chat = await createTopic(request, `waits-${STAMP}`, { projectPath: pathOf(kid!) });
    const topics = (await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { sessionKey: string }> };
    const sessionKey = topics.topics[chat.id]!.sessionKey;
    const questions = [{ class: "decision", question: "Which branch?", header: "Branch", options: [{ label: "main", description: "" }, { label: "feat", description: "" }], multiSelect: false }];
    try {
      expect((await request.post(`${E2E_BASE}/api/test/streams/partial`, { data: { sessionKey } })).ok()).toBe(true);
      await seedMessage(request, {
        sessionKey,
        role: "assistant",
        content: "I need a choice:",
        toolCalls: [{ id: `ask-${STAMP}`, name: "mcp__topics__ask_user_question", args: { questions }, status: "waiting_for_input", startedAt: Date.now() - 2_000, userInputSchema: { kind: "questions", questions } }],
      });
      // One leg of the ask bridge is enough: it parks the question on the session.
      await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/ask-user`, { data: { questions, legMs: 1000 } });
      await resetPaneStore(page.request, []);
      await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
        data: { viewMode: "state", showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [] },
      });
      await page.goto("/");
      const waiting = page.locator('[data-testid="sidebar-state-section-needs-you"]');
      await expect(waiting.locator('[data-row-name="chat"]')).toHaveText(chat.name, { timeout: 20_000 });

      await setPins(page, [`project:${pathOf(FOLDER)}`]);
      await page.reload();
      await expect(page.locator(`[data-pinned-tile="project:${pathOf(FOLDER)}"]`)).toBeVisible({ timeout: 15_000 });
      // Pressed again until the reloaded page has its attention snapshot.
      await expect(async () => {
        await page.keyboard.press("Meta+j");
        await expect(page.getByText("I need a choice:")).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 20_000 });
    } finally {
      await setPins(page, []);
      await deleteTopic(request, chat.id).catch(() => {});
    }
  });

  test("TOPIC-FOLDER-01d: a folder created while the page is open appears without a reload", async ({ page, request }) => {
    const box = "e2e-folder-late-box";
    const kid = "e2e-folder-late-kid";
    const ids: string[] = [];
    let chatId: string | null = null;
    const register = async (name: string) => {
      const path = `${ROOT}/${name}`;
      mkdirSync(path, { recursive: true });
      const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
      expect(res.status(), await res.text()).toBe(201);
      const { id } = (await res.json()) as { id: string };
      ids.push(id);
      return id;
    };
    try {
      const kidId = await register(kid);
      chatId = (await createTopic(request, `late-${STAMP}`, { projectPath: `${ROOT}/${kid}` })).id;
      await page.goto("/");
      await openSidebar(page);
      await expect(projectRow(page, exactly(kid))).toBeVisible({ timeout: 15_000 });
      await expect(anyRow(page, box)).toHaveCount(0);
      let loads = 0;
      page.on("load", () => { loads++; });

      const boxId = await register(box);
      const merged = await request.patch(`${E2E_BASE}/api/projects/${kidId}`, { data: { parentId: boxId, mergeMode: "accorpa" } });
      expect(merged.ok(), await merged.text()).toBe(true);

      await expect(projectRow(page, exactly(box))).toBeVisible({ timeout: 15_000 });
      const chevron = page.getByTestId(`project-chevron-${box}`);
      if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
      await expect(member(page, kid)).toBeVisible();
      await expect(anyRow(page, kid)).toHaveCount(1);
      expect(loads).toBe(0);
    } finally {
      if (chatId) await deleteTopic(request, chatId).catch(() => {});
      for (const id of [...ids].reverse()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
    }
  });

  test("TOPIC-FOLDER-02b: dropping on a project that only has a worktree merges nothing", async ({ page, request }) => {
    const repo = `${ROOT}/e2e-folder-repo`;
    const tree = `${ROOT}/e2e-folder-tree`;
    const mover = `${ROOT}/e2e-folder-mover`;
    for (const path of [repo, tree, mover]) mkdirSync(path, { recursive: true });
    // A `.git` file under `worktrees/` is what makes a folder a linked worktree to the server.
    writeFileSync(`${tree}/.git`, `gitdir: ${repo}/.git/worktrees/e2e-folder-tree\n`);
    const ids: string[] = [];
    const chats: string[] = [];
    try {
      for (const path of [repo, tree, mover]) {
        const name = path.slice(path.lastIndexOf("/") + 1);
        const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path } });
        expect(res.ok(), await res.text()).toBe(true);
        ids.push(((await res.json()) as { id: string }).id);
      }
      const merged = await request.patch(`${E2E_BASE}/api/projects/${ids[1]}`, { data: { parentId: ids[0], mergeMode: "accorpa" } });
      expect(merged.ok(), await merged.text()).toBe(true);
      for (const path of [repo, mover]) chats.push((await createTopic(request, `drop-${chats.length}-${STAMP}`, { projectPath: path })).id);

      const patches: unknown[] = [];
      page.on("request", (r) => {
        if (r.method() === "PATCH" && r.url().includes("/api/projects/")) patches.push(r.postDataJSON());
      });
      await page.goto("/");
      await openSidebar(page);
      const moving = projectRow(page, exactly("e2e-folder-mover"));
      await moving.dragTo(projectRow(page, exactly("e2e-folder-repo")));
      // A drop that does merge, to wait on: it must be the only one sent.
      await moving.dragTo(projectRow(page, exactly(FOLDER)));
      await expect.poll(() => patches.length).toBeGreaterThan(0);
      expect(patches).toEqual([expect.objectContaining({ parentId: rowIds[FOLDER] })]);
    } finally {
      for (const id of chats) await deleteTopic(request, id).catch(() => {});
      for (const id of [...ids].reverse()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
    }
  });
});
