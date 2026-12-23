/**
 * Hidden project windows go after ten minutes without being looked at, all but
 * the most recent one, unless they hold work an unmount would lose or forget.
 *
 * The ten minutes are Playwright's clock: installed before the app loads, then
 * fast-forwarded. No assertion on megabytes, only on shells and elements; the
 * Chromium readings are printed on an `IDLE-PROJECTS {json}` line.
 *
 * A running turn and a live terminal are left to the unit tests
 * (`state/pane/residency/idleProjects.test.ts`).
 *
 * @covers LEAK-02
 */
import { mkdirSync, writeFileSync } from "fs";
import { expect, test, type Page } from "@playwright/test";
import { createTopic, deleteTopic, seedPaneStore, seedProjectInnerChats, seedProjectPane } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { canonicalTmpDir, initGitRepo, removeTmpDir } from "./helpers/file-project";
import { openProjectFromSidebar, projectWindow } from "./helpers/project-window";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.describe.configure({ timeout: 120_000 });

/** `HEAVY_IDLE_EVICT_MS` plus a margin, copied on purpose: a longer limit must turn this red. */
const IDLE_MS = 601_000;
/** `EVICT_DELAY_MS` (1.5 s) plus a margin. */
const EVICT_MS = 2_000;
const LONG = 120;
const LAST_LINE = "last line of the long chat";

/** What an agent's answer looks like, so the printed readings weigh what a real project weighs. */
const report = (i: number) => {
  const rows = Array.from({ length: 8 }, (_, n) => `| item ${i}.${n} | ${n * 13} ms | **ok** | \`src/mod${n}.ts\` |`).join("\n");
  const points = Array.from({ length: 8 }, (_, n) => `- point ${n}: the *reducer* keeps \`items[${n}]\` until the next commit`).join("\n");
  return `## Report ${i}\n\n| name | time | status | file |\n|---|---|---|---|\n${rows}\n\n${points}\n\n\`\`\`ts\nexport const f${i} = (x: number) => x * ${i};\n\`\`\``;
};

interface Project { name: string; dir: string; paneId: string; long: string; short: string }
const projects: Project[] = [];

test.beforeAll(async ({ request }) => {
  const stamp = Date.now();
  projects.length = 0;
  for (let p = 0; p < 4; p++) {
    const name = `idle-proj${p + 1}`;
    const dir = canonicalTmpDir(`${name}-`);
    mkdirSync(`${dir}/src`, { recursive: true });
    writeFileSync(`${dir}/notes.txt`, "first line\n");
    writeFileSync(`${dir}/src/index.ts`, "export const one = 1;\n");
    initGitRepo(dir, "initial");
    const ids: string[] = [];
    for (const [c, count] of [LONG, 2].entries()) {
      const topic = await createTopic(request, `Idle ${p + 1}.${c + 1} ${stamp}`, { projectPath: dir });
      const seed = (i: number) => seedMessage(request, {
        sessionKey: `topic:${topic.id.slice(0, 8)}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: i === count - 1 ? LAST_LINE : i % 2 === 0 ? `Question ${i} of chat ${c + 1}` : report(i),
        sortOrder: 1000 + i,
      });
      for (let i = 0; i < count; i += 10) {
        await Promise.all(Array.from({ length: Math.min(10, count - i) }, (_, n) => seed(i + n)));
      }
      ids.push(topic.id);
    }
    projects.push({ name, dir, paneId: "", long: ids[0]!, short: ids[1]! });
  }
});

test.afterAll(async ({ request }) => {
  for (const p of projects) {
    for (const id of [p.long, p.short]) await deleteTopic(request, id).catch(() => {});
    removeTmpDir(p.dir);
  }
});

test.beforeEach(async ({ request, page }) => {
  await seedPaneStore(request, () => ({
    panes: {},
    groups: { "group:default": { id: "group:default", paneIds: [], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
  await request.put(`${E2E_BASE}/api/ui-state/panels`, { data: { openPanels: [] } });
  for (const p of projects) {
    await seedProjectInnerChats(request, p.dir, [p.long, p.short]);
    p.paneId = await seedProjectPane(request, p.dir);
  }
  await page.clock.install({ time: Date.now() });
});

const shells = (page: Page) => page.locator('[data-pane-shell^="project:"]');
const shell = (page: Page, p: Project) => page.locator(`[data-pane-shell="${p.paneId}"]`);
const visibleComposer = (page: Page) => projectWindow(page).locator('[data-pane-shell][data-pane-visible="1"] textarea').first();
const scroller = (page: Page) => page.locator('[data-testid="chat-message-list"]:visible').first();

async function show(page: Page, p: Project): Promise<void> {
  const tab = page.getByTestId(`pane-tab-${p.paneId}`);
  if (await tab.count()) await tab.click();
  else await openProjectFromSidebar(page, new RegExp(p.name));
  await expect(shell(page, p)).toHaveAttribute("data-pane-visible", "1", { timeout: 15_000 });
}

async function openChat(page: Page, id: string): Promise<void> {
  // The pane id of a chat tab is `chat:<topicId>`. Not scoped to `project-window`: the tab row can be portaled.
  await page.locator(`[data-testid="pane-tab-chat:${id}"]:visible`).click();
  await expect(projectWindow(page).locator(`[data-pane-shell$="${id}"][data-pane-visible="1"]`)).toBeAttached();
  await expect(visibleComposer(page)).toBeVisible();
}

/** Visits 2, 3, 4 in order and comes back to 1: 4 is the most recent hidden one. */
async function visitAll(page: Page, onFirstVisit?: (p: Project) => Promise<void>): Promise<void> {
  await goToApp(page);
  for (const p of [...projects.slice(1), projects[0]!]) {
    await show(page, p);
    await openChat(page, p.short);
    await openChat(page, p.long);
    await expect(scroller(page).getByText(LAST_LINE)).toBeVisible();
    await onFirstVisit?.(p);
  }
  await expect(shells(page)).toHaveCount(4);
}

async function letTenMinutesPass(page: Page): Promise<void> {
  await page.clock.fastForward(IDLE_MS);
  await page.clock.fastForward(EVICT_MS);
}

const distanceFromBottom = (page: Page) =>
  scroller(page).evaluate((root) => {
    const el = [root, ...root.querySelectorAll<HTMLElement>("*")].find((e) => e.scrollHeight > e.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(e).overflowY));
    return el ? Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) : -1;
  });

async function reading(page: Page, browserName: string) {
  const elements = await page.evaluate(() => document.querySelectorAll("*").length);
  if (browserName !== "chromium") return { elements };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.send("HeapProfiler.collectGarbage");
  const m = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
  await cdp.detach();
  return { elements, nodes: m.Nodes, listeners: m.JSEventListeners, heapMB: Math.round((m.JSHeapUsedSize! / 1048576) * 10) / 10 };
}

test("ten minutes unmount the hidden projects but the most recent one", async ({ page, browserName }) => {
  const [p1, , , p4] = projects as [Project, Project, Project, Project];
  await visitAll(page);
  const before = await reading(page, browserName);
  await letTenMinutesPass(page);
  await expect(shells(page)).toHaveCount(2);
  await expect(shell(page, p1)).toHaveCount(1);
  await expect(shell(page, p4)).toHaveCount(1);
  const after = await reading(page, browserName);
  console.log("IDLE-PROJECTS " + JSON.stringify({ browserName, before, after }));
  // Two whole project windows went: far more than a fifth of the hidden weight.
  expect(after.elements).toBeLessThan(before.elements * 0.85);
});

test("an unmounted project comes back with its tab, its layout and its chat at the bottom", async ({ page }) => {
  const p2 = projects[1]!;
  await goToApp(page);
  await show(page, p2);
  await openChat(page, p2.long);
  await openChat(page, p2.short);
  const windowBefore = await projectWindow(page).boundingBox();
  const composerBefore = await visibleComposer(page).boundingBox();
  for (const p of [projects[2]!, projects[3]!, projects[0]!]) {
    await show(page, p);
    await openChat(page, p.long);
  }
  await letTenMinutesPass(page);
  await expect(shell(page, p2)).toHaveCount(0);

  await show(page, p2);
  await expect(projectWindow(page).locator(`[data-pane-shell$="${p2.short}"][data-pane-visible="1"]`)).toBeAttached();
  await expect(scroller(page).getByText(LAST_LINE)).toBeVisible();
  expect(await projectWindow(page).boundingBox()).toEqual(windowBefore);
  await expect.poll(() => visibleComposer(page).boundingBox()).toEqual(composerBefore);
  await openChat(page, p2.long);
  await expect(scroller(page).getByText(LAST_LINE)).toBeVisible();
  await expect.poll(() => distanceFromBottom(page)).toBeGreaterThanOrEqual(0);
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(40);
});

test("a project with a draft stays mounted", async ({ page }) => {
  const [, p2, p3] = projects as [Project, Project, Project, Project];
  const draft = "draft that keeps its project";
  await visitAll(page, async (p) => { if (p === p2) await visibleComposer(page).fill(draft); });
  await letTenMinutesPass(page);
  await expect(shell(page, p3)).toHaveCount(0);
  await expect(shells(page)).toHaveCount(3);
  await expect(shell(page, p2)).toHaveCount(1);
  await show(page, p2);
  await expect(visibleComposer(page)).toHaveValue(draft);
});

test("a project with unsaved file text stays mounted", async ({ page }) => {
  const [, p2, p3] = projects as [Project, Project, Project, Project];
  const typed = "UNSAVED-TEXT";
  const editor = () => projectWindow(page).locator(".cm-content:visible").first();
  await visitAll(page, async (p) => {
    if (p !== p2) return;
    await projectWindow(page).getByRole("treeitem", { name: /notes\.txt/ }).dblclick();
    await expect(editor()).toContainText("first line");
    await editor().click();
    await page.keyboard.type(typed);
    await expect(editor()).toContainText(typed);
  });
  await letTenMinutesPass(page);
  await expect(shell(page, p3)).toHaveCount(0);
  await expect(shell(page, p2)).toHaveCount(1);
  await show(page, p2);
  await expect(editor()).toContainText(typed);
});

test("a project with a chat left scrolled up stays mounted", async ({ page }) => {
  const [, p2, p3] = projects as [Project, Project, Project, Project];
  let readingAt = -1;
  await visitAll(page, async (p) => {
    if (p !== p2) return;
    const box = (await scroller(page).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -900);
    await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(300);
    // The wheel is still being applied: take the position once two readings in a row agree.
    await expect.poll(async () => {
      const previous = readingAt;
      readingAt = await distanceFromBottom(page);
      return readingAt === previous;
    }, { intervals: [250] }).toBe(true);
  });
  await letTenMinutesPass(page);
  await expect(shell(page, p3)).toHaveCount(0);
  await expect(shell(page, p2)).toHaveCount(1);
  await show(page, p2);
  await expect.poll(async () => Math.abs((await distanceFromBottom(page)) - readingAt)).toBeLessThan(40);
});
