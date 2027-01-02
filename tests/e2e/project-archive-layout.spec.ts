import { test } from "./fixtures/layout.fixture";
import { expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { cachedLiveTopics } from "./helpers/topics-cache";
import { createTopic, deleteTopic, resetPaneStore, seedProjectPane } from "./helpers/api-fixtures";
import { mkdirSync, writeFileSync } from "fs";
import { hermetic } from "./fixtures/hermetic";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectPanesKey } from "../../shared/project-keys";
import { boardIdForPath } from "../../client/src/lib/board";
import { addPaneInProject, openProjectFromSidebar, projectWindow } from "./helpers/project-window";
import { randomUUID } from "crypto";
import { execFileSync } from "child_process";
import type { APIRequestContext, Locator, Page, TestInfo } from "@playwright/test";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE } from "./helpers/test-server";
import { videoAt } from "./video-evidence";
import { createProjectSingletonPaneId } from "../../client/src/state/pane/adapters/paneConfig";

// Its own file and its own project, because the test archives the project:
// in project-tabs.spec.ts it would change the project every other test uses.
hermetic(test);
test.use({ video: videoAt("on", { width: 1280, height: 800 }) });

let projectTopicId: string | null = null;
const PROJECT_PATH = canonicalTmpDir("e2e-project-archive");

test.describe("Project archive", () => {
  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    writeFileSync(`${PROJECT_PATH}/package.json`, JSON.stringify({ name: "e2e-project-archive" }, null, 2));
    const topic = await createTopic(request, "E2E-ProjectArchive", { projectPath: PROJECT_PATH });
    projectTopicId = topic.id;
  });

  test.afterAll(async ({ request }) => {
    if (projectTopicId) await deleteTopic(request, projectTopicId);
    removeTmpDir(PROJECT_PATH);
  });

  test.beforeEach(async ({ page }) => {
    // Same surface as project-tabs.spec.ts: only this project's tab is open.
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, PROJECT_PATH);
  });

  const openTestProject = (page: import("@playwright/test").Page) =>
    openProjectFromSidebar(page, /e2e-project-archive/);

  // Archiving a project forgets its layout, so un-archiving starts clean. The
  // page memory of session-only panes (the background preview of
  // PROJECT-TABS-MOBILE-01b) is part of that layout, and the archived window,
  // still mounted for a few commits after the forget, used to save it back:
  // archived, restored and reopened in the same page, the project brought back
  // its Git preview.
  test("PROJECT-TABS-02d: an archived project reopens without its background preview tab", async ({
    page,
  }) => {
    test.info().annotations.push({ type: "spec", description: "PROJECT-TABS-02" });
    const panesKey = projectPanesKey(PROJECT_PATH);
    const gitPaneId = createProjectSingletonPaneId(PROJECT_PATH, "git");
    const legacyGitPaneId = `git:${randomUUID()}`;
    const seeded = await page.request.put(`/api/ui-state/${panesKey}`, {
      data: {
        nonChatPanes: [{ id: legacyGitPaneId, type: "git", title: "Git", preview: true }],
        openChatTopicIds: [],
      },
    });
    expect(seeded.ok()).toBe(true);
    // A second tab in the project's group: closing the project then re-renders
    // the group while the window is still mounted, and that render is the one
    // that ran the save effect again after the forget. Alone in its group, the
    // window unmounts in the same commit and the defect does not show.
    const side = await createTopic(page.request, "E2E-ProjectTabs-Side");

    await goToApp(page);
    await openTestProject(page);
    const projectWin = projectWindow(page);
    await expect(projectWin.locator(`[data-pane-id="${gitPaneId}"]`)).toHaveCount(1, { timeout: 10000 });
    // A browser next to it takes the active slot: the Git tab is now a
    // background preview, open but kept out of the snapshot.
    await addPaneInProject(page, "new-tab-create-browser");
    await expect(projectWin.locator('[data-pane-id^="browser:"]').first()).toBeAttached({ timeout: 10000 });
    await expect
      .poll(() => page.evaluate(({ key, id }) => {
        const raw = localStorage.getItem(key);
        const panes: { id: string }[] = raw ? (JSON.parse(raw).nonChatPanes ?? []) : [];
        return panes.some((p) => p.id === id);
      }, { key: panesKey, id: gitPaneId }), { timeout: 10000 })
      .toBe(false);
    // Nor on the server, or the reopen would take it back from there and this
    // would measure the server snapshot instead of the page memory.
    await expect
      .poll(async () => {
        const res = await page.request.get(`/api/ui-state/${panesKey}`);
        const body = (await res.json()) as { value?: { nonChatPanes?: { id: string }[] } };
        return (body.value?.nonChatPanes ?? []).some((p) => p.id === gitPaneId);
      }, { timeout: 10000 })
      .toBe(false);

    // Archive from the sidebar row menu. The commit is deferred by the pending
    // countdown, so the wait is on the request it ends with.
    const archived = page.waitForResponse(
      (r) => r.url().includes("/api/topics/bulk-archive") && r.request().method() === "POST",
      { timeout: 15000 },
    );
    const row = page
      .locator('[aria-label="Topics sidebar"] button')
      .filter({ hasText: /e2e-project-archive/ })
      .first();
    await row.click({ button: "right" });
    await page.getByRole("button", { name: "Archivia il progetto" }).click();
    expect((await archived).ok()).toBe(true);
    await expect(page.locator('[data-testid="project-window"]')).toHaveCount(0, { timeout: 10000 });

    const restored = await page.request.post("/api/topics/bulk-archive", {
      data: { projectPath: PROJECT_PATH, archived: false },
    });
    expect(restored.ok()).toBe(true);
    // Restoring the chats opens nothing, and the archive left no tab to hold the
    // row: the project tab comes back the way the sidebar gesture opens it.
    await seedProjectPane(page.request, PROJECT_PATH);

    // Same page, no reload: the page memory is still there to be read.
    await openTestProject(page);
    const reopened = projectWindow(page);
    await expect(reopened.locator('[data-testid="panel-tab-bar"]').first()).toBeVisible({ timeout: 10000 });
    await expect(reopened.locator(`[data-pane-id="${gitPaneId}"]`)).toHaveCount(0);
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key) ?? "", panesKey))
      .not.toContain(gitPaneId);
    await deleteTopic(page.request, side.id);
  });
});

/**
 * Archiving from the sidebar marks the `projects` row, so a project with no
 * chat of its own can be archived, stays away after a reload and comes back.
 *
 * @covers PROJECT-16
 */
test.describe("Project archive: the project, not only its chats", () => {
  const STAMP = Date.now();
  const ROOT = canonicalTmpDir("e2e-shelf");
  const ids: string[] = [];
  const chats: string[] = [];

  test.afterAll(async ({ request }) => {
    for (const id of chats) await deleteTopic(request, id).catch(() => {});
    for (const id of [...ids].reverse()) await request.delete(`${E2E_BASE}/api/projects/${id}`).catch(() => {});
    removeTmpDir(ROOT);
  });

  const pathOf = (name: string) => `${ROOT}/${name}`;
  const exactly = (name: string) => new RegExp(`^${name}$`);

  async function register(request: APIRequestContext, name: string): Promise<string> {
    mkdirSync(pathOf(name), { recursive: true });
    const res = await request.post(`${E2E_BASE}/api/projects`, { data: { name, slug: `${name}-${STAMP}`, path: pathOf(name) } });
    expect(res.status(), await res.text()).toBe(201);
    const { id } = (await res.json()) as { id: string };
    ids.push(id);
    return id;
  }

  const rowArchived = async (request: APIRequestContext, name: string) =>
    ((await (await request.get(`${E2E_BASE}/api/projects?path=${encodeURIComponent(pathOf(name))}`)).json()) as { archived: boolean }).archived;

  async function showArchivedRows(page: Page, showArchived: boolean) {
    await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
      data: { viewMode: "timeline", showArchived, expandedNodes: [], pinnedItems: [], pinnedLayout: [] },
    });
  }

  async function open(page: Page, anchor: string) {
    await goToApp(page);
    const section = page.getByRole("button", { name: /sezione Progetti/ });
    if ((await section.count()) > 0 && (await section.getAttribute("aria-expanded")) === "false") await section.click();
    await expect(projectRow(page, exactly(anchor))).toBeVisible({ timeout: 15_000 });
  }

  const shot = (page: Page, testInfo: TestInfo, name: string) => page.screenshot({ path: testInfo.outputPath(`${name}.png`) });

  async function choose(page: Page, name: string, entry: "Archivia il progetto" | "Ripristina il progetto") {
    await projectRow(page, exactly(name)).click({ button: "right" });
    await page.getByRole("button", { name: entry, exact: true }).click();
  }

  /** The commit waits for the countdown: the row's flag is what says it happened. */
  const committed = (request: APIRequestContext, name: string, archived: boolean) =>
    expect.poll(() => rowArchived(request, name), { timeout: 15_000 }).toBe(archived);

  test("PROJECT-16a: an empty project leaves the sidebar, stays out and is restored", async ({ page, request }, testInfo) => {
    const [empty, anchor] = ["e2e-shelf-empty", "e2e-shelf-anchor"];
    await register(request, empty);
    await register(request, anchor);
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await seedProjectPane(page.request, pathOf(empty));
    await open(page, anchor);
    await expect(projectRow(page, exactly(empty))).toBeVisible();
    await shot(page, testInfo, "empty-before");

    await choose(page, empty, "Archivia il progetto");
    await committed(request, empty, true);
    await expect(projectRow(page, exactly(empty))).toHaveCount(0);
    await shot(page, testInfo, "empty-archived");

    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(empty))).toHaveCount(0);

    await showArchivedRows(page, true);
    await page.reload();
    await open(page, anchor);
    await choose(page, empty, "Ripristina il progetto");
    await committed(request, empty, false);
    // The restored project opens its tab: the reload waits for the server to hold it.
    await expect
      .poll(async () => (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).text()), { timeout: 15_000 })
      .toContain(`project:${encodeURIComponent(pathOf(empty))}`);
    await showArchivedRows(page, false);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(empty))).toBeVisible();
    await shot(page, testInfo, "empty-restored");
  });

  test("PROJECT-16b: archiving a folder leaves its projects on the first level, restoring takes them back", async ({ page, request }, testInfo) => {
    const box = "e2e-shelf-box";
    const kids = ["e2e-shelf-alpha", "e2e-shelf-beta"];
    const boxId = await register(request, box);
    for (const kid of kids) {
      const id = await register(request, kid);
      const res = await request.patch(`${E2E_BASE}/api/projects/${id}`, { data: { parentId: boxId, mergeMode: "accorpa" } });
      expect(res.ok(), await res.text()).toBe(true);
      chats.push((await createTopic(request, `shelf-${kid}-${STAMP}`, { projectPath: pathOf(kid) })).id);
    }
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    for (const kid of kids) await seedProjectPane(page.request, pathOf(kid));
    await open(page, box);
    const member = (name: string) => page.locator(`[data-folder-member="${name}"]`);
    const chevron = page.getByTestId(`project-chevron-${box}`);
    if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
    for (const kid of kids) await expect(member(kid)).toBeVisible();

    await projectRow(page, exactly(box)).click({ button: "right" });
    await expect(page.getByTestId("archive-folder-note")).toHaveText("I 2 progetti al suo interno restano e passano al primo livello.");
    await shot(page, testInfo, "folder-menu");
    await page.getByRole("button", { name: "Archivia il progetto" }).click();
    await committed(request, box, true);
    const firstLevel = async () => {
      await expect(projectRow(page, exactly(box))).toHaveCount(0);
      for (const kid of kids) {
        await expect(member(kid)).toHaveCount(0);
        await expect(projectRow(page, exactly(kid))).toBeVisible();
      }
    };
    await firstLevel();
    for (const kid of kids) expect(await rowArchived(request, kid)).toBe(false);
    await shot(page, testInfo, "folder-archived");

    await page.reload();
    await open(page, kids[0]!);
    await firstLevel();

    await showArchivedRows(page, true);
    await page.reload();
    await open(page, box);
    await choose(page, box, "Ripristina il progetto");
    await committed(request, box, false);
    if ((await chevron.getAttribute("aria-expanded")) === "false") await chevron.click();
    for (const kid of kids) await expect(member(kid)).toBeVisible({ timeout: 15_000 });
    await shot(page, testInfo, "folder-restored");
  });

  test("PROJECT-16c: a project whose chats live only in a working copy archives them", async ({ page, request }) => {
    const repo = "e2e-shelf-repo";
    const copy = pathOf("e2e-shelf-copy");
    mkdirSync(pathOf(repo), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", pathOf(repo), "-c", "user.name=t", "-c", "user.email=t@example.test", ...args]);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "root");
    git("worktree", "add", "-q", "-b", "side", copy);
    await register(request, repo);
    const chat = await createTopic(request, `shelf-copy-${STAMP}`, { projectPath: copy });
    chats.push(chat.id);
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(repo));
    await open(page, repo);

    await choose(page, repo, "Archivia il progetto");
    await committed(request, repo, true);
    await expect
      .poll(async () => ((await (await request.get(`${E2E_BASE}/api/topics/${chat.id}`)).json()) as { topic: { archived?: boolean } }).topic.archived, { timeout: 15_000 })
      .toBe(true);
    await expect(projectRow(page, exactly(repo))).toHaveCount(0);
  });

  // A folder nobody registered (or gone from disk) has no row to mark: it still closes.
  test("PROJECT-16d: an entry with no projects row and no chats closes without an error", async ({ page, request }, testInfo) => {
    const [loose, anchor] = ["e2e-shelf-loose", "e2e-shelf-keeper"];
    await register(request, anchor);
    mkdirSync(pathOf(loose), { recursive: true });
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await seedProjectPane(page.request, pathOf(loose));
    await open(page, anchor);
    await expect(projectRow(page, exactly(loose))).toBeVisible();

    const answered = page.waitForResponse((r) => r.url().includes("/api/topics/bulk-archive"), { timeout: 15_000 });
    await choose(page, loose, "Archivia il progetto");
    expect((await answered).status()).toBe(200);
    await expect(projectRow(page, exactly(loose))).toHaveCount(0);
    await expect(page.getByTestId("toast")).toHaveCount(0);
    await expect
      .poll(async () => (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).text()), { timeout: 15_000 })
      .not.toContain(`"id":"project:${encodeURIComponent(pathOf(loose))}"`);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(loose))).toHaveCount(0);
    await shot(page, testInfo, "no-row-archived");
  });

  test("PROJECT-16e: a refused archive says a sentence in the interface language and keeps the project", async ({ page, request }, testInfo) => {
    const name = "e2e-shelf-refused";
    await register(request, name);
    const chat = await createTopic(request, `shelf-refused-${STAMP}`, { projectPath: pathOf(name) });
    chats.push(chat.id);
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(name));
    await open(page, name);
    await page.route("**/api/projects/*/archive", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal server text" }) }));

    await choose(page, name, "Archivia il progetto");
    await expect(page.getByTestId("toast")).toContainText("Non è stato possibile archiviare il progetto. Riprova.", { timeout: 15_000 });
    await expect(page.getByText("internal server text")).toHaveCount(0);
    await expect(projectRow(page, exactly(name))).toBeVisible();
    expect(await rowArchived(request, name)).toBe(false);
    const { topic } = (await (await request.get(`${E2E_BASE}/api/topics/${chat.id}`)).json()) as { topic: { archived?: boolean } };
    expect(topic.archived).toBeFalsy();
    await shot(page, testInfo, "refused");
  });

  async function twoChats(request: APIRequestContext, name: string): Promise<string[]> {
    const made: string[] = [];
    for (const n of [1, 2]) {
      made.push((await createTopic(request, `shelf-${name}-${n}-${STAMP}`, { projectPath: pathOf(name) })).id);
    }
    chats.push(...made);
    return made;
  }

  /** One by one and with the page open, as a person does: the client only knows
   *  the archived chats it has seen. */
  async function archiveEach(page: Page, ids: string[]): Promise<void> {
    for (const id of ids) {
      const res = await page.request.delete(`${E2E_BASE}/api/topics/${id}`, { data: { archived: true } });
      expect(res.ok(), await res.text()).toBe(true);
    }
    // The chats leave the client's live cache once it has taken the archive in.
    await expect
      .poll(async () => {
        const live = await cachedLiveTopics(page);
        return ids.some((id) => live.includes(id));
      }, { timeout: 15_000 })
      .toBe(false);
  }

  const paneRecord = async (request: APIRequestContext, name: string) =>
    (await (await request.get(`${E2E_BASE}/api/ui-state/${projectPanesKey(pathOf(name))}`)).text());

  /** A browser pane left in the project's tab record: it alone keeps the row up. */
  async function leaveBrowserPane(request: APIRequestContext, name: string): Promise<void> {
    const res = await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(pathOf(name))}`, {
      data: { nonChatPanes: [{ id: `browser:${name}`, type: "browser", title: "Left behind" }], openChatTopicIds: [] },
    });
    expect(res.ok()).toBe(true);
  }

  test("PROJECT-16h: a project whose chats are all archived offers «Archive», not «Restore»", async ({ page, request }, testInfo) => {
    const [name, anchor] = ["e2e-shelf-done", "e2e-shelf-done-keeper"];
    await register(request, name);
    await register(request, anchor);
    const made = await twoChats(request, name);
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await seedProjectPane(page.request, pathOf(name));
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toBeVisible();
    await archiveEach(page, made);

    await projectRow(page, exactly(name)).click({ button: "right" });
    await expect(page.getByRole("button", { name: "Archivia il progetto", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Ripristina il progetto", exact: true })).toHaveCount(0);
    await expect(page.getByTestId("project-folder-missing")).toHaveCount(0);
    await shot(page, testInfo, "all-archived-menu");
    await page.getByRole("button", { name: "Archivia il progetto", exact: true }).click();
    await committed(request, name, true);
    await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await expect
      .poll(async () => (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).text()), { timeout: 15_000 })
      .not.toContain(`"id":"project:${encodeURIComponent(pathOf(name))}"`);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toHaveCount(0);

    // Really archived now: with archived rows shown it offers «Restore».
    await showArchivedRows(page, true);
    await page.reload();
    await open(page, anchor);
    await projectRow(page, exactly(name)).click({ button: "right" });
    await expect(page.getByRole("button", { name: "Ripristina il progetto", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Archivia il progetto", exact: true })).toHaveCount(0);

    // Restored, it stays on screen: its tab opens, no chat does.
    await page.getByRole("button", { name: "Ripristina il progetto", exact: true }).click();
    await committed(request, name, false);
    await expect
      .poll(async () => (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).text()), { timeout: 15_000 })
      .toContain(`project:${encodeURIComponent(pathOf(name))}`);
    await showArchivedRows(page, false);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toBeVisible();
  });

  test("PROJECT-16i: an entry with no projects row and no folder on disk is archived for good", async ({ page, request }, testInfo) => {
    const [name, anchor] = ["e2e-shelf-gone", "e2e-shelf-gone-keeper"];
    await register(request, anchor);
    mkdirSync(pathOf(name), { recursive: true });
    const made = await twoChats(request, name);
    removeTmpDir(pathOf(name));
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await seedProjectPane(page.request, pathOf(name));
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toBeVisible();
    await archiveEach(page, made);

    await projectRow(page, exactly(name)).click({ button: "right" });
    await expect(page.getByRole("button", { name: "Archivia il progetto", exact: true })).toBeVisible();
    await expect(page.getByTestId("project-folder-missing")).toHaveText("La cartella non esiste più sul disco.");
    await shot(page, testInfo, "missing-folder-menu");
    await page.getByRole("button", { name: "Archivia il progetto", exact: true }).click();
    await expect(projectRow(page, exactly(name))).toHaveCount(0, { timeout: 15_000 });
    await expect
      .poll(async () => (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).text()), { timeout: 15_000 })
      .not.toContain(`"id":"project:${encodeURIComponent(pathOf(name))}"`);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toHaveCount(0);
  });

  test("PROJECT-16j: a row held only by a left browser pane is archived from its own button", async ({ page, request }, testInfo) => {
    const [name, anchor] = ["e2e-shelf-held", "e2e-shelf-held-keeper"];
    await register(request, anchor);
    mkdirSync(pathOf(name), { recursive: true });
    const made = await twoChats(request, name);
    removeTmpDir(pathOf(name));
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await leaveBrowserPane(request, name);
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toBeVisible();
    await archiveEach(page, made);

    await projectRow(page, exactly(name)).click({ button: "right" });
    await expect(page.getByRole("button", { name: "Archivia il progetto", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Ripristina il progetto", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await projectRow(page, exactly(name)).hover();
    await shot(page, testInfo, "held-row-button");
    await page.getByRole("button", { name: `Archivia progetto ${pathOf(name)}`, exact: true }).click();
    await expect(projectRow(page, exactly(name))).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => paneRecord(request, name), { timeout: 15_000 }).not.toContain(`browser:${name}`);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toHaveCount(0);
    expect(await paneRecord(request, name)).not.toContain(`browser:${name}`);
  });

  test("PROJECT-16l: a pinned browser closed long ago does not keep an entry with no projects row", async ({ page, request }, testInfo) => {
    const [name, anchor] = ["e2e-shelf-pinned", "e2e-shelf-pinned-keeper"];
    const context = `shelf-pinned-${STAMP}`;
    await register(request, anchor);
    mkdirSync(pathOf(name), { recursive: true });
    const made = await twoChats(request, name);
    removeTmpDir(pathOf(name));
    await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
      data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [`browser:${context}`], pinnedLayout: [] },
    });
    // What a project browser leaves once its tab is closed: the pin and its origin.
    await page.addInitScript(({ id, projectPath }) => {
      localStorage.setItem("topics-browser-origin-v1", JSON.stringify({
        [id]: { projectPath, url: "https://example.test/", title: "Pinned and closed", ts: Date.now() },
      }));
    }, { id: context, projectPath: pathOf(name) });
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toBeVisible();
    await archiveEach(page, made);

    await choose(page, name, "Archivia il progetto");
    await expect(projectRow(page, exactly(name))).toHaveCount(0, { timeout: 15_000 });
    await expect
      .poll(async () => (await (await request.get(`${E2E_BASE}/api/ui-state/sidebar-state`)).text()), { timeout: 15_000 })
      .not.toContain(`browser:${context}`);
    await page.reload();
    await open(page, anchor);
    await expect(projectRow(page, exactly(name))).toHaveCount(0);
    await shot(page, testInfo, "pinned-browser-gone");
  });

  test("PROJECT-16m: open work is said before archiving, and restoring gives back exactly what the archive closed", async ({ page, request }, testInfo) => {
    const [name, anchor] = ["e2e-shelf-whole", "e2e-shelf-whole-keeper"];
    await register(request, name);
    await register(request, anchor);
    const [old, live] = await twoChats(request, name);
    const card = await request.post(`${E2E_BASE}/api/boards/${boardIdForPath(pathOf(name))}/tasks`, { data: { text: `Still to do ${STAMP}` } });
    expect(card.ok(), await card.text()).toBe(true);
    const shell = await request.post(`${E2E_BASE}/api/terminal/sessions`, { data: { cwd: pathOf(name), cols: 80, rows: 24 } });
    expect(shell.ok(), await shell.text()).toBe(true);
    const terminalId = ((await shell.json()) as { id: string }).id;
    const panesKey = projectPanesKey(pathOf(name));
    const pinned = [`project:${pathOf(name)}`];
    await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
      data: { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: pinned, pinnedLayout: [] },
    });
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(anchor));
    await seedProjectPane(page.request, pathOf(name));
    const tabs = await request.put(`${E2E_BASE}/api/ui-state/${panesKey}`, {
      data: {
        nonChatPanes: [{ id: `terminal:${terminalId}`, type: "terminal", title: "Shell" }, { id: `browser:${name}`, type: "browser", title: "Left behind" }],
        openChatTopicIds: [],
      },
    });
    expect(tabs.ok()).toBe(true);

    const stored = async <T>(key: string) => ((await (await request.get(`${E2E_BASE}/api/ui-state/${key}`)).json()) as { value: T }).value;
    const archivedChat = async (id: string) =>
      ((await (await request.get(`${E2E_BASE}/api/topics/${id}`)).json()) as { topic?: { archived?: boolean }; archived?: boolean });
    const isArchived = async (id: string) => { const b = await archivedChat(id); return !!(b.topic ?? b).archived; };
    const state = async () => ({
      tabs: ((await stored<{ nonChatPanes?: { id: string }[] }>(panesKey))?.nonChatPanes ?? []).map((p) => p.id).sort(),
      pins: (await stored<{ pinnedItems?: string[] }>("sidebar-state")).pinnedItems,
      chats: [await isArchived(old!), await isArchived(live!)],
    });

    // Pinned, the project is a tile of the «Fissati» group and not a row.
    const tile = page.getByRole("treeitem", { name: exactly(name) });
    const chooseOnTile = async (entry: "Archivia il progetto" | "Ripristina il progetto") => {
      await tile.click({ button: "right" });
      await page.getByRole("button", { name: entry, exact: true }).click();
    };

    await open(page, anchor);
    await archiveEach(page, [old!]);
    await expect(tile).toBeVisible();
    const before = await state();
    expect(before.chats).toEqual([true, false]);
    expect(before.tabs).toContain(`browser:${name}`);

    const ask = page.getByTestId("archive-project-open-work");
    await chooseOnTile("Archivia il progetto");
    await expect(ask).toContainText("Ha 1 card aperta.");
    await expect(ask).toContainText("Ha 1 terminale aperto");
    await shot(page, testInfo, "open-work-asked");
    await page.getByRole("button", { name: "Annulla", exact: true }).click();
    await expect(ask).toHaveCount(0);
    expect(await rowArchived(request, name)).toBe(false);
    expect(await state()).toEqual(before);

    await chooseOnTile("Archivia il progetto");
    await page.getByRole("dialog").getByRole("button", { name: "Archivia il progetto", exact: true }).click();
    await committed(request, name, true);
    await expect.poll(state, { timeout: 15_000 }).toEqual({ tabs: [], pins: [], chats: [true, true] });

    await expect(tile).toHaveCount(0);
    await expect(projectRow(page, exactly(name))).toHaveCount(0);
    // Restored from the archived rows, after a reload: nothing comes from the page's memory.
    await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
      data: { viewMode: "timeline", showArchived: true, expandedNodes: [], pinnedItems: [], pinnedLayout: [] },
    });
    await page.reload();
    await open(page, anchor);
    await choose(page, name, "Ripristina il progetto");
    await committed(request, name, false);
    await expect.poll(state, { timeout: 15_000 }).toEqual(before);
    await page.reload();
    await open(page, anchor);
    await expect(tile).toBeVisible();
    expect(await state()).toEqual(before);
    const sessions = (await (await request.get(`${E2E_BASE}/api/terminal/sessions`)).json()) as { id: string }[];
    expect(sessions.map((s) => s.id)).toContain(terminalId);
    await tile.click({ button: "right" });
    await expect(page.getByRole("button", { name: "Archivia il progetto", exact: true })).toBeVisible();
    await shot(page, testInfo, "whole-restored");
    await request.delete(`${E2E_BASE}/api/terminal/sessions/${terminalId}`);
  });

  async function folderWithOneProject(request: APIRequestContext, box: string, kid: string) {
    const boxId = await register(request, box);
    const kidId = await register(request, kid);
    const res = await request.patch(`${E2E_BASE}/api/projects/${kidId}`, { data: { parentId: boxId, mergeMode: "accorpa" } });
    expect(res.ok(), await res.text()).toBe(true);
    chats.push((await createTopic(request, `shelf-${kid}-${STAMP}`, { projectPath: pathOf(kid) })).id);
  }

  test("PROJECT-16f: the folder notice can take the archive back", async ({ page, request }, testInfo) => {
    const [box, kid] = ["e2e-shelf-crate", "e2e-shelf-gamma"];
    await folderWithOneProject(request, box, kid);
    await showArchivedRows(page, false);
    await resetPaneStore(page.request, []);
    await seedProjectPane(page.request, pathOf(kid));
    // The page clock runs the countdown out below without waiting on it.
    await page.clock.install();
    await open(page, box);
    const sent: string[] = [];
    page.on("request", (r) => {
      if (/\/api\/(topics\/bulk-archive|projects\/[^/]+\/archive)/.test(r.url())) sent.push(r.url());
    });

    await choose(page, box, "Archivia il progetto");
    const toast = page.getByTestId("toast");
    await expect(toast).toContainText("Il progetto al suo interno resta e passa al primo livello.");
    await shot(page, testInfo, "folder-notice");
    await toast.getByTestId("toast-action").click();
    // Past the countdown nothing has been sent.
    await page.clock.fastForward(10_000);
    await expect(projectRow(page, exactly(box))).toBeVisible();
    expect(await rowArchived(request, box)).toBe(false);
    expect(sent).toEqual([]);
  });

  // With a finger a row shows no «+» at rest, and the row in front keeps only its
  // close: the menu of a project row is the long press (LAYOUT-47).
  async function longPress(row: Locator) {
    await row.evaluate(async (el) => {
      const r = el.getBoundingClientRect();
      const finger = new Touch({ identifier: 1, target: el, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 });
      const fire = (type: string, touches: Touch[]) =>
        el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches, targetTouches: touches, changedTouches: [finger] }));
      fire("touchstart", [finger]);
      await new Promise((held) => setTimeout(held, 750));
      fire("touchend", []);
    });
  }

  test.describe("with a finger", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("PROJECT-16g: the row menu says where the folder's projects go", async ({ page, request }, testInfo) => {
      const [box, kid] = ["e2e-shelf-trunk", "e2e-shelf-delta"];
      await folderWithOneProject(request, box, kid);
      await showArchivedRows(page, false);
      await resetPaneStore(page.request, []);
      await seedProjectPane(page.request, pathOf(kid));
      await page.addInitScript(() => {
        const cur = JSON.parse(localStorage.getItem("app-settings") ?? "{}") as Record<string, unknown>;
        localStorage.setItem("app-settings", JSON.stringify({ ...cur, sidebarCollapsed: false }));
      });
      await page.goto(E2E_BASE);
      const row = projectRow(page, exactly(box));
      await expect(row).toBeVisible({ timeout: 15_000 });
      await longPress(row);
      await expect(page.getByTestId("archive-folder-note")).toHaveText("Il progetto al suo interno resta e passa al primo livello.");
      await shot(page, testInfo, "folder-menu-touch");
    });

    test("PROJECT-16k: the touch menu offers the same «Archive» over archived chats", async ({ page, request }, testInfo) => {
      const name = "e2e-shelf-finger";
      await register(request, name);
      const made = await twoChats(request, name);
      await showArchivedRows(page, false);
      await resetPaneStore(page.request, []);
      await seedProjectPane(page.request, pathOf(name));
      await page.addInitScript(() => {
        const cur = JSON.parse(localStorage.getItem("app-settings") ?? "{}") as Record<string, unknown>;
        localStorage.setItem("app-settings", JSON.stringify({ ...cur, sidebarCollapsed: false }));
      });
      await page.goto(E2E_BASE);
      const row = projectRow(page, exactly(name));
      await expect(row).toBeVisible({ timeout: 15_000 });
      await archiveEach(page, made);
      await longPress(row);
      await expect(page.getByRole("button", { name: "Archivia il progetto", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Ripristina il progetto", exact: true })).toHaveCount(0);
      await shot(page, testInfo, "all-archived-touch");
      await page.getByRole("button", { name: "Archivia il progetto", exact: true }).tap();
      await committed(request, name, true);
      await expect(projectRow(page, exactly(name))).toHaveCount(0);
    });
  });
});
