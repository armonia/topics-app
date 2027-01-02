/**
 * The archive is off the boot path, and nothing is lost.
 *
 * Measured 2026-09-05 on the workspace of the person using the app: 1,554
 * topics, 1,535 archived, and `GET /api/topics` carried all of them - 872 KB,
 * 1.4 s on a loaded machine - for 19 rows the sidebar draws; `topics-cache`
 * rewrote the same 872 KB on every change of any topic. Now the boot list is
 * the live topics, after the first frame comes a sample of the archive
 * (`?archived=1&sample=1`), and all of it only when a surface draws or searches it.
 *
 * What this spec proves, in the real app against the test server:
 *  1. an archived topic is NOT in the boot payload, NOT in the sidebar, NOT in
 *     `topics-cache`, and no archive cache is written at all (B1);
 *  2. «Mostra archiviati» (allow-italian: the UI label) brings its row back and reopening it restores it
 *     (tab open, `archived:false` on the server) - the 2-state model intact;
 *  3. a surface that shows a closed chat with the toggle OFF - a pinned row -
 *     still resolves its name on a device that boots with empty caches;
 *  4. ⌘K finds a closed chat on its first search, and while the archive is on its
 *     way it says so and never that there is nothing;
 *  5. a tab whose chat was closed elsewhere closes, and one the server does not
 *     answer for stays.
 *
 * @covers TOPIC-01 ARCHIVE-BOOT-01
 * @covers STORAGE-WAL-01
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test, expect } from "./fixtures/topic-management.fixture";
import { createTopic, archiveTopic, cleanupAll, fetchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { cachedLiveTopics } from "./helpers/topics-cache";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { closeProfileMenu, openColumnViewMenu } from "./helpers/open-perf-panel";

hermetic(test);

const isWholeArchive = (url: string): boolean => {
  const u = new URL(url);
  return u.pathname === "/api/topics" && u.searchParams.get("archived") === "1" && !u.searchParams.has("sample");
};
const isByName = (url: string): boolean => {
  const u = new URL(url);
  return u.pathname === "/api/topics" && u.searchParams.has("ids");
};

const SIDEBAR_STATE_CLEAN = { viewMode: "timeline", showArchived: false, expandedNodes: [], pinnedItems: [] as string[] };

test.describe("Topics — the archive is off the boot path", () => {
  const ids: string[] = [];

  test.beforeAll(async ({ request }) => {
    await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: SIDEBAR_STATE_CLEAN });
  });

  test.afterAll(async ({ request }) => {
    await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: SIDEBAR_STATE_CLEAN });
    await cleanupAll(request, { topics: ids });
  });

  // The pane-store is one for the whole serial suite: start from nothing, the
  // test creates the topic it needs and createTopic opens its tab.
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, []);
  });

  test("ARCHIVE-BOOT-01: an archived topic leaves the boot list and the live cache; «Mostra archiviati» brings it back and reopening restores it", async ({
    topicPage,
    page,
    request,
  }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-01" });
    const name = `E2E-ArchiveBoot-${Date.now()}`;
    const topic = await createTopic(request, name);
    ids.push(topic.id);

    await topicPage.goto();
    await expect(topicPage.findTopic(new RegExp(name))).toBeVisible({ timeout: 10000 });

    // Closed as another device would close it: the server flips the flag and
    // purges the tab from the shared pane state.
    await archiveTopic(request, topic.id);

    // Reload, and read the boot list the page itself fetches: the plain
    // `GET /api/topics`, not `?archived=1` and not a `/api/topics/...` route.
    const bootList = page.waitForResponse((r) => {
      const u = new URL(r.url());
      return r.request().method() === "GET" && u.pathname === "/api/topics" && u.search === "";
    });
    // A sample is fetched in idle after the first frame, the archive not at all.
    const sample = page.waitForResponse((r) => new URL(r.url()).searchParams.get("sample") === "1", { timeout: 20000 });
    let archiveReads = 0;
    page.on("request", (r) => { if (isWholeArchive(r.url())) archiveReads++; });
    await topicPage.goto();
    const boot = (await (await bootList).json()) as { topics: Record<string, { archived: boolean }> };
    expect(boot.topics[topic.id], "the boot list must not carry an archived topic").toBeUndefined();
    expect(Object.values(boot.topics).some((t) => t.archived), "no archived row at all in the boot list").toBe(false);

    // Not in the sidebar with the toggle off.
    await expect(topicPage.findTopic(new RegExp(name))).toHaveCount(0, { timeout: 10000 });

    // Nothing of the archive is cached: no archived key is written, and the
    // live cache never holds the archived topic.
    expect((await sample).ok(), "the sample was fetched after the first frame").toBe(true);
    expect(archiveReads, "nobody asked for the whole archive").toBe(0);
    expect(await page.evaluate(() => window.localStorage.getItem("topics-archived-cache"))).toBeNull();
    // A copy left by the page before still holds the topic until the boot list
    // has been written over it.
    await expect.poll(() => cachedLiveTopics(page), { timeout: 8_000 }).not.toContain(topic.id);

    // «Mostra archiviati» (allow-italian: the UI label): the row is back. The
    // toggle sits in the menu under the user card, the one door of the chrome
    // since card 022db87b (on the phone, the title button): `openProfileMenu`
    // picks the trigger for the screen.
    await openColumnViewMenu(page);
    const archiveToggle = page.getByTestId("settings-archived");
    await expect(archiveToggle).toBeVisible({ timeout: 3000 });
    await archiveToggle.click();
    await closeProfileMenu(page);
    const row = topicPage.findTopic(new RegExp(name));
    await expect(row).toBeVisible({ timeout: 10000 });

    // Reopening from the archive restores it: tab open, and the server agrees.
    await row.click();
    await expect(
      page.locator('[data-testid="panel-tab-bar"]').getByText(new RegExp(name)).first(),
    ).toBeVisible({ timeout: 10000 });
    await expect
      .poll(async () => (await fetchTopic(request, topic.id))?.archived, { timeout: 10000 })
      .toBe(false);
  });

  test("ARCHIVE-BOOT-02: a pinned closed chat keeps its name on a device that boots with empty caches", async ({
    topicPage,
    page,
    request,
  }) => {
    test.info().annotations.push({ type: "spec", description: "TOPIC-01" });
    // A pinned row is the one surface that draws a closed chat with the
    // toggle OFF (the pinnedIds escape in buildSidebarItems). The boot list does
    // not carry it: the window asks for it by name.
    const name = `E2E-ArchivePin-${Date.now()}`;
    const topic = await createTopic(request, name);
    ids.push(topic.id);
    await request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, {
      data: { ...SIDEBAR_STATE_CLEAN, pinnedItems: [topic.id] },
    });
    await archiveTopic(request, topic.id);

    // A device that never saw this topic: both caches empty before the app runs.
    await page.addInitScript(() => {
      try {
        window.localStorage.removeItem("topics-cache");
        window.localStorage.removeItem("topics-archived-cache");
      } catch { /* storage denied: the app boots from the server anyway */ }
    });
    await topicPage.goto();

    const row = topicPage.findTopic(new RegExp(name));
    await expect(row).toBeVisible({ timeout: 15000 });
    await expect(row).toHaveAttribute("data-pinned", "true");
  });

  test("ARCHIVE-BOOT-01b: ⌘K finds a closed chat on its first search, and says it is looking while the archive travels", async ({
    topicPage,
    page,
    request,
  }) => {
    const name = `Zanzibar${Date.now()}`;
    const topic = await createTopic(request, name);
    ids.push(topic.id);
    await archiveTopic(request, topic.id);
    // Out of the sample: the folder's latest closed chats are these.
    for (let i = 0; i < 5; i++) {
      const later = await createTopic(request, `E2E-Later-${i}-${Date.now()}`);
      ids.push(later.id);
      await archiveTopic(request, later.id);
    }
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => isWholeArchive(url.href), async (route) => { await held; await route.continue(); });
    await topicPage.goto();
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("dialog").getByRole("combobox").fill(name);
    await expect(page.getByTestId("new-tab-archive-wait").filter({ visible: true })).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("new-tab-no-match")).toHaveCount(0);
    release();
    await expect(page.getByRole("option", { name: new RegExp(name) }).first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("new-tab-archive-wait")).toHaveCount(0);
  });

  test("ARCHIVE-BOOT-01c: a tab closes when the server says its chat is closed, never because the answer fails", async ({
    topicPage,
    page,
    request,
  }) => {
    const name = `E2E-ArchiveTab-${Date.now()}`;
    const topic = await createTopic(request, name);
    ids.push(topic.id);
    for (let i = 0; i < 5; i++) {
      const later = await createTopic(request, `E2E-After-${i}-${Date.now()}`);
      ids.push(later.id);
      await archiveTopic(request, later.id);
    }
    // Closed straight in the database, and long ago: the archive gesture would take
    // the tab out of the layout, and here the layout still has it.
    await resetPaneStore(request, [topic.id]);
    execFileSync("sqlite3", ["-cmd", ".timeout 5000", join(E2E_DATA_DIR, "topics.db"),
      `UPDATE topics SET archived = 1, updated_at = '2020-01-01T00:00:00.000Z' WHERE id = '${topic.id}';`]);
    let asked = 0;
    let answers = false;
    await page.route((url) => isByName(url.href), (route) => {
      asked++;
      return answers ? route.continue() : route.abort();
    });
    const tab = page.locator(`[data-testid="panel-tab-bar"] [data-pane-id="${topic.id}"]`);
    await topicPage.goto();
    await expect.poll(() => asked, { timeout: 15000 }).toBeGreaterThan(1);
    await expect(tab.first()).toBeVisible();
    answers = true;
    await expect(tab).toHaveCount(0, { timeout: 20000 });
  });

  test("ARCHIVE-BOOT-01d: a closed chat the server does not reopen keeps its tab, says so, and the retry opens it", async ({
    topicPage,
    page,
    request,
  }) => {
    const topic = await createTopic(request, `E2E-ArchiveRetry-${Date.now()}`);
    ids.push(topic.id);
    for (let i = 0; i < 5; i++) {
      const later = await createTopic(request, `E2E-Newer-${i}-${Date.now()}`);
      ids.push(later.id);
      await archiveTopic(request, later.id);
    }
    await archiveTopic(request, topic.id);
    execFileSync("sqlite3", ["-cmd", ".timeout 5000", join(E2E_DATA_DIR, "topics.db"),
      `UPDATE topics SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = '${topic.id}';`]);
    let refuses = true;
    let byName = 0;
    page.on("response", (r) => { if (isByName(r.url()) && r.url().includes(topic.id)) byName++; });
    await page.route((url) => url.pathname.startsWith(`/api/topics/${topic.id}`), (route) => (refuses ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "no", details: "no room on the disk" }) }) : route.continue()));
    await topicPage.goto();
    await page.evaluate((id) => window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId: id, mode: "permanent" } })), topic.id);
    const tab = page.locator(`[data-testid="panel-tab-bar"] [data-pane-id="${topic.id}"]`);
    const retry = page.getByTestId("chat-reopen-retry");
    await expect(retry).toBeVisible({ timeout: 10000 });
    await expect(tab).toBeVisible();
    // The window now hears that the chat is there, and closed: it is drawn with its
    // messages and its field, and the notice is one row above the field.
    await expect.poll(() => byName, { timeout: 15000 }).toBeGreaterThan(0);
    const chat = page.locator(`[data-chat-topic-id="${topic.id}"]`);
    const strip = chat.getByTestId("reopen-strip");
    await expect(strip).toBeVisible({ timeout: 10000 });
    await expect(strip).toContainText("no room on the disk");
    const field = chat.getByTestId("composer-card");
    await field.locator("textarea").fill("a draft");
    const [row, box] = [await strip.boundingBox(), await field.boundingBox()];
    expect(row!.y + row!.height).toBeLessThanOrEqual(box!.y + 1);
    expect(row!.height).toBeLessThan(60);
    for (const w of [375, 768, 1440, 3440]) { await page.setViewportSize({ width: w, height: 900 }); await page.waitForTimeout(900); await page.screenshot({ path: `test-results/proof/reopen-${w}.jpg`, type: "jpeg", quality: 80 }); }
    await page.setViewportSize({ width: 1440, height: 900 });
    refuses = false;
    await retry.click();
    await expect.poll(async () => (await fetchTopic(request, topic.id))?.archived, { timeout: 10000 }).toBe(false);
    await expect(tab).toBeVisible();
    await expect(strip).toHaveCount(0);
    await expect(field.locator("textarea")).toHaveValue("a draft");
  });
});
