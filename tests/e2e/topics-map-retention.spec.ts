import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type CDPSession, type Page } from "@playwright/test";
import { projectPanesKey } from "../../shared/project-keys";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, fetchTopic, patchTopic, seedPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";

hermetic(test);

/**
 * OLD COPIES OF THE TOPICS MAP MUST DIE.
 *
 * Every `topic:updated` makes a new `Record<id, Topic>` with one entry per topic
 * of the workspace, archive included. Callbacks of different renders that capture
 * each other through a shared V8 scope context keep every past map alive: one
 * more copy per update, for as long as the window is open.
 *
 * The count is taken on the objects themselves (`Runtime.queryObjects`, which
 * collects first), not on heap bytes: a copy of the map shares its topics with
 * the others, so its weight disappears in the noise while its number does not.
 *
 * @covers LEAK-02
 */

/** Archived rows: enough for the map to be told apart by its size alone. */
const ARCHIVED_COUNT = 2_100;
const MIN_MAP_KEYS = 2_000;
const FIRST_SAMPLE = 10;
const LAST_SAMPLE = 40;
/** The current map, the previous fiber's, and a few refs one commit behind. */
const MAX_LIVE_COPIES = 6;
const WIDTHS = [375, 768, 1440, 3440];
const REPLY = "The current one, and only that.";
const SHOTS_DIR = "test-results/visual-proof";

/** Straight into the test server's SQLite: 2,100 POSTs would cost more than the whole spec. */
function seedArchive(): void {
  const now = new Date().toISOString();
  execFileSync("sqlite3", [
    "-cmd",
    ".timeout 5000",
    join(E2E_DATA_DIR, "topics.db"),
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ARCHIVED_COUNT})
     INSERT OR IGNORE INTO topics (id, name, slug, session_key, archived, created_at, updated_at)
     SELECT 'retention-' || i, 'Retention ' || i, 'retention-' || i, 'topic-retention-' || i, 1, '${now}', '${now}' FROM n;`,
  ]);
}

/** Opens the app with the archived rows on, which is what holds the whole archive in the map. */
async function openWithArchive(page: Page): Promise<void> {
  await page.request.put(`${E2E_BASE}/api/ui-state/sidebar-state`, { data: { viewMode: "timeline", showArchived: true, expandedNodes: [], pinnedItems: [] } });
  const archive = page.waitForResponse((r) => r.url().endsWith("/api/topics?archived=1") && r.ok(), { timeout: 20_000 });
  await goToApp(page);
  await (await archive).finished();
}

/** Live objects that are a whole topics map: big enough, and holding the open topic. */
async function liveMaps(cdp: CDPSession, topicId: string): Promise<number> {
  for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
  const proto = await cdp.send("Runtime.evaluate", { expression: "Object.prototype", objectGroup: "retention" });
  const found = await cdp.send("Runtime.queryObjects", {
    prototypeObjectId: proto.result.objectId!,
    objectGroup: "retention",
  });
  const counted = await cdp.send("Runtime.callFunctionOn", {
    objectId: found.objects.objectId!,
    functionDeclaration: `function (id, min) {
      let maps = 0;
      for (const o of this) {
        if (Object.getPrototypeOf(o) !== Object.prototype) continue;
        const own = Object.getOwnPropertyDescriptor(o, id);
        if (!own || !own.value || own.value.id !== id) continue;
        if (Object.keys(o).length >= min) maps++;
      }
      return maps;
    }`,
    arguments: [{ value: topicId }, { value: MIN_MAP_KEYS }],
    returnByValue: true,
  });
  await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "retention" });
  if (counted.exceptionDetails) throw new Error(counted.exceptionDetails.text);
  return counted.result.value as number;
}

type Between = (update: number) => Promise<void>;

/** Real renames, each one waited for on screen: a batch of frames would commit fewer maps than updates. */
async function rename(page: Page, topicId: string, label: string, from: number, to: number, between?: Between): Promise<void> {
  const tab = page.locator('[role="tab"]').filter({ hasText: label });
  for (let i = from; i <= to; i++) {
    await patchTopic(page.request, topicId, { name: `${label} r${i}.` });
    await expect(tab.filter({ hasText: `${label} r${i}.` }).first()).toBeVisible({ timeout: 10_000 });
    await between?.(i);
  }
}

async function measure(page: Page, surface: string, topicId: string, label: string, between?: Between): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.enable");
    // The archive reaches the state one commit after its response.
    await expect.poll(() => liveMaps(cdp, topicId), { timeout: 15_000 }).toBeGreaterThan(0);
    const start = await liveMaps(cdp, topicId);
    await rename(page, topicId, label, 1, FIRST_SAMPLE, between);
    const first = await liveMaps(cdp, topicId);
    await rename(page, topicId, label, FIRST_SAMPLE + 1, LAST_SAMPLE, between);
    const last = await liveMaps(cdp, topicId);
    const line = `[topics-map-retention] ${surface}: N=0 ${start}, N=${FIRST_SAMPLE} ${first}, N=${LAST_SAMPLE} ${last}`;
    console.log(line);
    expect(last, `${line}: live copies of the topics map`).toBeLessThanOrEqual(MAX_LIVE_COPIES);
    // Under the limit and still climbing is the same leak, seen early: a chain of
    // callbacks went from 5 to 7 between the two samples, where a sound window stays put.
    expect(last - first, `${line}: copies gained in ${LAST_SAMPLE - FIRST_SAMPLE} updates`).toBeLessThanOrEqual(1);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** One more message in the chat, waited for on screen: the step between two topic updates. */
function rowIn(page: Page, chatId: string): Between {
  return async (update) => {
    const content = `Row number ${update}.`;
    const res = await page.request.post(`${E2E_BASE}/api/topics/${chatId}/system-message`, { data: { content } });
    expect(res.ok(), "the message is posted").toBe(true);
    await expect(page.getByText(content, { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  };
}

async function openPanes(request: APIRequestContext, ...panes: Array<{ id: string } & Record<string, unknown>>): Promise<void> {
  await seedPaneStore(request, () => ({
    panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
    groups: { "group:default": { id: "group:default", paneIds: panes.map((pane) => pane.id), splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
}

const PREVIEW = '[data-preview-tab="true"]';

/** A project chat opened as a click in the list opens it: in the provisional tab. */
async function openPreview(page: Page, chatId: string): Promise<void> {
  await expect(page.locator('[data-testid="project-window"]').first()).toBeAttached({ timeout: 15_000 });
  await page.evaluate(
    (id) => window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId: id, mode: "preview" } })),
    chatId,
  );
  await expect(page.locator(PREVIEW).getByText(REPLY).first()).toBeVisible({ timeout: 15_000 });
}

async function shoot(
  page: Page,
  surface: string,
  { text, open, widths = WIDTHS }: { text?: string; open?: () => Promise<void>; widths?: number[] } = {},
): Promise<void> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  // The phone's list closed, as after a tap on a chat: open, it covers the pane under test.
  await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await goToApp(page);
    await open?.();
    await expect(page.getByTestId("composer-card").filter({ visible: true }).first()).toBeInViewport({ timeout: 15_000 });
    await expect(page.getByTestId("chat-skeleton")).toHaveCount(0, { timeout: 15_000 });
    if (text) await expect(page.getByText(text).filter({ visible: true }).first()).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ animations: "disabled", path: `${SHOTS_DIR}/topics-map-${surface}-${width}.jpg`, type: "jpeg", quality: 70 });
  }
}

test.describe("Live copies of the topics map", () => {
  test.describe.configure({ timeout: 60_000 });

  let projectPath = "";

  test.beforeAll(() => {
    seedArchive();
    projectPath = join(realpathSync(tmpdir()), "e2e-topics-map-retention");
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(join(projectPath, "package.json"), "{}");
  });

  test.afterAll(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  async function openProjectChat(request: APIRequestContext, name: string): Promise<string> {
    const topic = await createTopic(request, name, { projectPath });
    const inner = await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(projectPath)}`, {
      data: { nonChatPanes: [], openChatTopicIds: [topic.id], activeChatTopicId: topic.id },
    });
    expect(inner.ok(), "the project layout is seeded").toBe(true);
    await openPanes(request, { id: `project:${encodeURIComponent(projectPath)}`, type: "project", title: "Retention", projectPath });
    return topic.id;
  }

  /** A chat with a thread: the callbacks of the pane are held by its messages too. */
  async function createChat(request: APIRequestContext, name: string, opts?: { projectPath: string }): Promise<string> {
    const topic = await createTopic(request, name, opts);
    const { sessionKey } = (await fetchTopic(request, topic.id)) as unknown as { sessionKey: string };
    await seedMessage(request, { sessionKey, role: "user", content: "Which map is this?" });
    await seedMessage(request, { sessionKey, role: "assistant", content: REPLY });
    return topic.id;
  }

  test("LEAK-02b: a project window keeps no past map after 40 topic updates", async ({ page, request }) => {
    const id = await openProjectChat(request, "Project map");
    await openWithArchive(page);
    await measure(page, "project", id, "Project map");
  });

  // A live chat, not an idle one. In a preview tab the pane's `sendMessage` changes at every topic
  // update, while the callbacks over the thread change at every message: only the two ALTERNATING
  // link one render to the one before. Without messages in between, the unfixed code stays at 3.
  test("LEAK-02c: a chat keeps no past map after 40 topic updates between its messages", async ({ page, request }) => {
    const chat = await createChat(request, "Chat map");
    const other = await createTopic(request, "Other map");
    await openPanes(
      request,
      { id: chat, type: "chat", title: "Chat map", topicId: chat },
      { id: other.id, type: "chat", title: "Other map", topicId: other.id },
    );
    await openWithArchive(page);
    await page.getByTestId(`pane-tab-${chat}`).click();
    await expect(page.locator(`[data-pane-shell="${chat}"][data-pane-visible="1"]`)).toBeAttached();
    await expect(page.getByText(REPLY).first()).toBeVisible();
    await expect(page.getByTestId(`pane-tab-${chat}`).locator(".italic"), "the chat is a preview tab").toHaveCount(1);
    await measure(page, "chat", other.id, "Other map", rowIn(page, chat));
  });

  // The same alternation one level down: a project's preview chat gets its `sendMessage` from
  // ProjectWindow, not from the standalone group.
  test("LEAK-02d: a project's preview chat keeps no past map after 40 topic updates between its messages", async ({ page, request }) => {
    const chat = await createChat(request, "Project preview", { projectPath });
    const sibling = await openProjectChat(request, "Neighbour map");
    await openWithArchive(page);
    await expect(page.locator('[role="tab"]').filter({ hasText: "Neighbour map" }).first()).toBeVisible();
    await openPreview(page, chat);
    await measure(page, "project preview", sibling, "Neighbour map", rowIn(page, chat));
    await expect(page.locator(PREVIEW), "still a preview tab at the end").toHaveCount(1);
  });

  // Visual proof for check-design-system (openspec/changes/topics-map-closure-retention/visual-proof.json).
  test("the project window at the four review widths", async ({ page, request }) => {
    await openProjectChat(request, "Project review");
    await shoot(page, "project");
  });

  // One page per width: after a reload the preview comes back as a kept tab.
  for (const width of WIDTHS) {
    test(`a project's preview chat at ${width} px`, async ({ page, request }) => {
      const chat = await createChat(request, "Preview review", { projectPath });
      await openProjectChat(request, "Pinned review");
      await shoot(page, "project-preview", { text: REPLY, open: () => openPreview(page, chat), widths: [width] });
      await expect(page.locator(PREVIEW)).toHaveCount(1);
    });
  }

  test("the chat at the four review widths", async ({ page, request }) => {
    const chat = await createChat(request, "Chat review");
    await openPanes(request, { id: chat, type: "chat", title: "Chat review", topicId: chat });
    await shoot(page, "chat", { text: REPLY });
  });
});
