/**
 * Tabs as wide as their names, and a project's numbers on its tab.
 *
 * @covers LAYOUT-TABS-01
 * @covers LAYOUT-TABS-02
 */
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, initGitRepo, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE, E2E_DATA_DIR, E2E_HOME } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants them.
const SHOTS = "test-results/visual-proof";
const NAMES = ["Ok", "Revisione prezzi", "Migrazione del database clienti"];
const LONG = Array.from({ length: 11 }, (_, i) => `Conversazione numero ${i + 1} sul rilascio`);

let dir = "";
let project = "";
const chats: string[] = [];

test.beforeAll(async ({ request }) => {
  mkdirSync(SHOTS, { recursive: true });
  dir = canonicalTmpDir("e2e-tabs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/package.json`, JSON.stringify({ name: "e2e-tabs", scripts: { dev: "sleep 120" } }));
  writeFileSync(`${dir}/note.md`, "one\n");
  initGitRepo(dir);
  writeFileSync(`${dir}/note.md`, "two\n");
  project = `project:${encodeURIComponent(dir)}`;
  for (const name of [...NAMES, ...LONG]) {
    chats.push((await createTopic(request, name)).id);
  }
});

test.afterAll(async ({ request }) => {
  for (const id of chats) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(dir);
});

/**
 * The app bar with these tabs, the first chat in front. A tab reads nothing by
 * itself, so each project's window is opened once first: that is what knows its
 * git state and its processes.
 */
async function open(page: Page, ids: string[], width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await resetPaneStore(page.request, ids);
  await page.goto("/");
  const bar = page.getByTestId("panel-tab-bar").first();
  await expect(bar.locator("[data-pane-id]")).toHaveCount(ids.length, { timeout: 15_000 });
  for (const id of ids.filter((i) => i.startsWith("project:"))) {
    await bar.locator(`[data-pane-id="${id}"]`).getByTestId("pane-tab-label").click();
    await expect(page.getByTestId("project-sidebar-git-section").filter({ visible: true })).toBeVisible({ timeout: 15_000 });
  }
  await bar.locator(`[data-pane-id="${chats[0]}"]`).click();
  return bar;
}

const widths = (bar: ReturnType<Page["locator"]>) =>
  bar.locator("[data-pane-id]").evaluateAll((tabs) => tabs.map((t) => Math.round(t.getBoundingClientRect().width)));

test("three names give three widths, none cut, and hovering moves nothing", async ({ page }) => {
  const bar = await open(page, chats.slice(0, 3));
  await expect.poll(async () => new Set(await widths(bar)).size).toBe(3);
  await expect.poll(() => bar.getByTestId("pane-tab-label").evaluateAll((labels) =>
    labels.filter((l) => l.scrollWidth > l.clientWidth + 1).map((l) => l.textContent),
  )).toEqual([]);
  const before = await widths(bar);
  for (const id of chats.slice(0, 3)) {
    await bar.locator(`[data-pane-id="${id}"]`).hover();
    await expect.poll(() => widths(bar)).toEqual(before);
  }
});

test("while a drag resizes the bar the names stay in their tabs, and the release gives the widths of a still bar", async ({ page }) => {
  const bar = await open(page, chats.slice(0, 5));
  const tabs = bar.locator("[data-pane-id]");
  const resize = (width: number) => page.setViewportSize({ width, height: 900 });
  const settled = async () => {
    let last = "";
    await expect.poll(async () => { const now = String(await widths(bar)); const same = now === last; last = now; return same; }, { intervals: [300] }).toBe(true);
    return last.split(",").map(Number);
  };
  const start = await settled();
  // What every divider says around its drag; the window's own edge moves the bar.
  await page.evaluate(() => window.dispatchEvent(new Event("topics:pane-resize-start")));
  let live = 0;
  for (let width = 1420; width >= 900; width -= 20) {
    await resize(width);
    const frame = await tabs.evaluateAll((all) => all.map((tab) => {
      const label = tab.querySelector('[data-testid="pane-tab-label"]')!.getBoundingClientRect();
      const box = tab.getBoundingClientRect();
      return { out: Math.max(label.right - box.right, box.left - label.left), live: (tab as HTMLElement).style.getPropertyValue("--tab-live-width") };
    }));
    for (const tab of frame) expect(tab.out).toBeLessThanOrEqual(0);
    if (frame.every((tab) => tab.live !== "")) live += 1;
  }
  expect(live).toBeGreaterThan(10);
  const dragged = await settled();
  expect(dragged).not.toEqual(start);
  await page.evaluate(() => window.dispatchEvent(new Event("topics:pane-resize-end")));
  const released = await settled();
  expect(released).toEqual(dragged);
  expect(await tabs.evaluateAll((all) => all.filter((tab) => (tab as HTMLElement).style.getPropertyValue("--tab-live-width")).length)).toBe(0);
  // The same bar, brought to the same width with no drag.
  await resize(1000);
  await settled();
  await resize(900);
  expect(await settled()).toEqual(released);
});

test("the project numbers show with two tabs and not with twelve", async ({ page }) => {
  const two = await open(page, [chats[0]!, project]);
  await expect(two.getByTestId("tab-project-number-git")).toBeVisible({ timeout: 15_000 });
  await expect(two.getByTestId("tab-project-number-git")).toHaveAttribute("title", /1/);

  // A click on a number opens its place: here the changes, in the project's column.
  await two.getByTestId("tab-project-number-git").click();
  await expect(page.getByTestId("project-sidebar-git-section").getByText("note.md")).toBeVisible({ timeout: 15_000 });

  // The first chat stays in the list: a second load keeps the tabs of the first.
  const twelve = await open(page, [chats[0]!, ...chats.slice(3, 13), project]);
  // Wide first: the numbers have loaded, so their absence at 1440 is about room.
  await page.setViewportSize({ width: 5120, height: 900 });
  await expect(twelve.getByTestId("tab-project-number-git")).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(twelve.getByTestId("tab-project-numbers")).toHaveCount(0);
});

/**
 * One point of a weekly quota risen three hours ago, and one call of this
 * project in that same hour: the server's own count gives the project 1%.
 */
function seedOnePointOfQuota(): () => void {
  const HOUR = 3_600_000;
  const hour = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;
  const history = join(E2E_HOME, ".topics", "usage-history");
  mkdirSync(history, { recursive: true });
  writeFileSync(join(history, "history.jsonl"), [10, 11]
    .map((pct, i) => JSON.stringify({ t: hour / 1000 + 1 + i, s: { "claude|e2e-account|7d": pct } }))
    .join("\n") + "\n");
  const db = join(E2E_DATA_DIR, "topics.db");
  execFileSync("sqlite3", [db, `INSERT INTO usage_records (timestamp, session_key, model, input_tokens, output_tokens, total_tokens, cost_usd, purpose, provider, measured, project_path)
    VALUES (${hour + 1_500}, 'e2e-tabs-quota', 'claude-opus-5-5', 0, 1000, 1000, 0, 'e2e-seed', 'claude', 1, '${dir.replace(/'/g, "''")}');`]);
  return () => {
    execFileSync("sqlite3", [db, "DELETE FROM usage_records WHERE session_key = 'e2e-tabs-quota';"]);
    rmSync(join(history, "history.jsonl"), { force: true });
  };
}

test("all four numbers sit beside a whole name, each with its hover text", async ({ page, request }) => {
  // The server shares one quota reading for a minute.
  test.setTimeout(180_000);
  const clearQuota = seedOnePointOfQuota();
  const limited = await request.post(`${E2E_BASE}/api/projects/quota-limit`, { data: { path: dir, limit: 30, unit: "pct" }, ignoreHTTPSErrors: true });
  expect(limited.ok()).toBe(true);
  await expect.poll(async () => {
    const { projects } = await (await request.get(`${E2E_BASE}/api/usage/projects/quota`, { ignoreHTTPSErrors: true })).json();
    return projects.find((p: { projectPath: string | null }) => p.projectPath === dir)?.measured24h;
  }, { timeout: 100_000, intervals: [2_000, 5_000] }).toBe(1);
  const started = await request.post(`${E2E_BASE}/api/scripts/run`, {
    data: { projectPath: dir, scriptName: "dev" },
    ignoreHTTPSErrors: true,
  });
  expect(started.ok()).toBe(true);
  const { processId } = await started.json();
  try {
    const bar = await open(page, [chats[0]!, project]);
    const tab = bar.locator(`[data-pane-id="${project}"]`);
    await tab.click();
    // A file is counted once it is open in the project's window.
    await tab.getByTestId("tab-project-number-git").click();
    await page.getByTestId("project-sidebar-git-section").getByText("note.md").dblclick();
    for (const kind of ["git", "processes", "files", "budget"]) {
      const number = tab.getByTestId(`tab-project-number-${kind}`);
      await expect(number).toBeVisible({ timeout: 20_000 });
      await expect(number).toHaveAttribute("title", /1/);
    }
    await page.screenshot({ path: `${SHOTS}/tabs-numbers-1440.jpg`, quality: 70 });
    await expect(tab.getByTestId("tab-project-number-budget")).toHaveText("1%/30%");
    // The name is whole to the fraction of a pixel: a third short already draws the dots.
    await expect.poll(() => tab.getByTestId("pane-tab-label").evaluate((label) => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return range.getBoundingClientRect().width - label.getBoundingClientRect().width;
    })).toBeLessThanOrEqual(0.05);
  } finally {
    await request.post(`${E2E_BASE}/api/scripts/${processId}/stop`, { ignoreHTTPSErrors: true });
    clearQuota();
  }
});

test("a project never opened in this page shows what the server already knows", async ({ page, request }) => {
  const started = await request.post(`${E2E_BASE}/api/scripts/run`, { data: { projectPath: dir, scriptName: "dev" }, ignoreHTTPSErrors: true });
  expect(started.ok()).toBe(true);
  const { processId } = await started.json();
  const bar = await open(page, [chats[0]!, project]);
  const tab = bar.locator(`[data-pane-id="${project}"]`);
  await tab.getByTestId("pane-tab-label").click();
  await tab.getByTestId("tab-project-number-git").click();
  await page.getByTestId("project-sidebar-git-section").getByText("note.md").dblclick();
  await expect(tab.getByTestId("tab-project-number-files")).toBeVisible({ timeout: 15_000 });
  await bar.locator(`[data-pane-id="${chats[0]}"]`).click();

  // A new load with the chat in front: the project's window never mounts.
  const reads: string[] = [];
  page.on("request", (r) => { const u = new URL(r.url()); if (/\/api\/(git|scripts)\b/.test(u.pathname)) reads.push(u.pathname + u.search); });
  await page.reload();
  for (const kind of ["git", "processes", "files"]) {
    await expect(tab.getByTestId(`tab-project-number-${kind}`)).toBeVisible({ timeout: 15_000 });
  }
  await expect(page.getByTestId("project-sidebar-git-section")).toHaveCount(0);
  expect(reads.sort()).toEqual(["/api/git/known", "/api/scripts"]);
  await request.post(`${E2E_BASE}/api/scripts/${processId}/stop`, { ignoreHTTPSErrors: true });
});

test("however full the strip, the questions behind a project are counted on its tab, whole", async ({ page, request }) => {
  const asking = (await createTopic(request, "Colore della vetrina", { projectPath: dir })).id;
  const url = `${E2E_BASE}/api/sessions/${encodeURIComponent(`topic:${asking.slice(0, 8)}`)}/open-questions`;
  for (const question of ["Tengo il vecchio logo?", "Quale foto in apertura?"]) {
    expect((await request.post(url, { data: { class: "decision", question, options: [{ label: "Sì" }, { label: "No" }] } })).status()).toBe(201);
  }
  try {
    const bar = await open(page, [...chats.slice(0, 10), project], 3440);
    const tab = bar.locator(`[data-pane-id="${project}"]`);
    const chip = tab.getByTestId("questions-chip");
    for (const [width, density] of [[3440, "full"], [1900, "compact"]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await expect(tab, `${width}`).toHaveAttribute("data-tab-density", density);
      await tab.scrollIntoViewIfNeeded();
      await page.mouse.move(width / 2, 600);
      await expect(chip.locator("[data-count]"), `${width}`).toHaveText("2");
      // Inside its tab, and every corner of it is its own.
      const out = await chip.evaluate((el) => {
        const [c, t] = [el.getBoundingClientRect(), el.closest('[role="tab"]')!.getBoundingClientRect()];
        const points = [[c.left + 3, c.top + 3], [c.right - 3, c.bottom - 3], [(c.left + c.right) / 2, (c.top + c.bottom) / 2]] as const;
        return { left: Math.min(0, c.left - t.left), right: Math.min(0, t.right - c.right), covered: points.filter(([x, y]) => !el.contains(document.elementFromPoint(x, y))).length };
      });
      expect(out, `${width}: cut or covered`).toEqual({ left: 0, right: 0, covered: 0 });
      await page.screenshot({ path: `${SHOTS}/tabs-asked-${width}.jpg`, quality: 80, clip: { x: 0, y: 0, width, height: 120 } });
    }
    await page.setViewportSize({ width: 1024, height: 900 });
    // Scrolled past the end of the strip: its number waits there, still, and every name keeps its two words.
    const row = bar.locator("[data-tab-list]");
    const kept = bar.getByTestId("strip-questions");
    await expect(kept.locator("[data-count]")).toHaveText("2");
    // The full amber of a tab that asks, and the black that reads on it.
    await expect(kept).toHaveCSS("background-color", "rgb(255, 167, 38)");
    await expect(kept.locator("[data-count]")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(row).toHaveJSProperty("scrollLeft", 0);
    expect(await bar.locator("[data-pane-id]").evaluateAll((tabs) => tabs.filter((t) => {
      const label = t.querySelector<HTMLElement>('[data-testid="pane-tab-label"]')!;
      return label.clientWidth === 0 || (t.getBoundingClientRect().width < 143.5 && label.scrollWidth > label.clientWidth + 1);
    }).map((t) => t.textContent))).toEqual([]);
    const place = () => kept.evaluate((el) => {
      const [c, bounds] = [el.getBoundingClientRect(), el.closest('[data-testid="panel-tab-bar"]')!.getBoundingClientRect()];
      const last = el.previousElementSibling!.getBoundingClientRect();
      return { x: c.left, inBar: c.right <= bounds.right, clearOfTabs: c.left >= last.right, covered: !el.contains(document.elementFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2)) };
    });
    const still = await place();
    expect(still).toEqual({ x: still.x, inBar: true, clearOfTabs: true, covered: false });
    await page.screenshot({ path: `${SHOTS}/tabs-asked-1024.jpg`, quality: 80, clip: { x: 0, y: 0, width: 1024, height: 120 } });
    // Wide enough again for every tab: it leaves, and does not hold its place by cutting the last one.
    await page.setViewportSize({ width: 1900, height: 900 });
    await expect(kept).toHaveCount(0);
    await expect(chip).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect(kept.locator("[data-count]")).toHaveText("2");
    expect(await place()).toEqual(still);
    // By hand, a little: it does not move, and neither does the strip on its own.
    await row.hover();
    await page.mouse.wheel(0, 200);
    await expect.poll(() => row.evaluate((el) => el.scrollLeft)).toBe(200);
    expect(await place()).toEqual(still);
    // To the end: the tab says it, and only the tab. The strip widens, and stays at its end.
    await page.mouse.wheel(0, 5_000);
    await expect(kept).toHaveCount(0);
    await expect(chip).toBeInViewport({ ratio: 1 });
    await page.mouse.wheel(0, -5_000);
    await expect(kept.locator("[data-count]")).toHaveText("2");
    await page.mouse.wheel(0, 100);
    await expect.poll(() => row.evaluate((el) => el.scrollLeft)).toBe(100);
    await kept.getByTestId("questions-chip").click();
    await expect(page.getByTestId("questions-deck")).toBeVisible({ timeout: 15_000 });
  } finally {
    await deleteTopic(request, asking).catch(() => {});
  }
});

test("a name too long for the widest tab is cut, and keeps its numbers", async ({ page }) => {
  const long = canonicalTmpDir(`e2e-tabs-un-progetto-dal-nome-${"molto-".repeat(20)}lungo`);
  mkdirSync(long, { recursive: true });
  writeFileSync(`${long}/note.md`, "one\n");
  initGitRepo(long);
  writeFileSync(`${long}/note.md`, "two\n");
  try {
    const bar = await open(page, [chats[0]!, project, `project:${encodeURIComponent(long)}`], 1900);
    // The short one carries its number: the numbers have loaded.
    await expect(bar.locator(`[data-pane-id="${project}"]`).getByTestId("tab-project-number-git")).toBeVisible({ timeout: 15_000 });
    const tab = bar.locator(`[data-pane-id="project:${encodeURIComponent(long)}"]`);
    await expect.poll(async () => Math.round((await tab.boundingBox())!.width)).toBeGreaterThan(480);
    // The name is cut, its number is not.
    await expect(tab.getByTestId("tab-project-number-git")).toBeVisible();
    expect(await tab.getByTestId("pane-tab-label").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  } finally {
    removeTmpDir(long);
  }
});

test("screenshots at four widths, light and dark", async ({ page }) => {
  const bar = await open(page, [...chats.slice(0, 3), project]);
  // At 768 the strip is short: the long names give the room, the short ones stay
  // whole, both when the window shrinks and when the page loads at that size.
  const shortCut = () => bar.getByTestId("pane-tab-label").evaluateAll((labels) =>
    labels.filter((l) => ["Ok", "Revisione prezzi"].includes(l.textContent ?? "") && l.scrollWidth > l.clientWidth + 1)
      .map((l) => l.textContent),
  );
  await page.setViewportSize({ width: 768, height: 900 });
  await expect.poll(shortCut).toEqual([]);
  await page.reload();
  await expect(bar.getByTestId("pane-tab-label")).toHaveCount(4);
  await expect.poll(shortCut).toEqual([]);
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${SHOTS}/tabs-${width}${colorScheme === "dark" ? "-dark" : ""}.jpg`, quality: 70 });
    }
  }
});

test("a long name takes the room left over, gives it back to a tab opened beside it, and the others never move", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-TABS-01" });
  const name = "Confronto fra i preventivi dei tre fornitori per il nuovo magazzino";
  const long = (await createTopic(request, name)).id;
  try {
    const bar = await open(page, [chats[0]!, long, chats[1]!], 1900);
    const label = bar.locator(`[data-pane-id="${long}"]`).getByTestId("pane-tab-label");
    await expect.poll(() => label.evaluate((el) => el.scrollWidth - el.clientWidth), { message: "read whole at 1900" }).toBeLessThanOrEqual(0);
    const [ok, whole, prices] = await widths(bar);
    expect(whole).toBeGreaterThan(350);

    // Hovering moves nothing.
    for (const id of [chats[0]!, long, chats[1]!]) await bar.locator(`[data-pane-id="${id}"]`).hover();
    expect(await widths(bar)).toEqual([ok, whole, prices]);

    /** Opens a tab from the column, and the widths of the first three on every frame until they rest. */
    const opened = async (id: string) => {
      await page.evaluate((ids) => {
        const w = window as unknown as { __frames: number[][] };
        w.__frames = [];
        const tick = () => {
          w.__frames.push(ids.map((i) => document.querySelector(`[role="tab"][data-pane-id="${i}"]`)?.getBoundingClientRect().width ?? 0));
          if (w.__frames.length < 60) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, [chats[0]!, long, chats[1]!]);
      await page.evaluate((topicId) => window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId, mode: "permanent", reveal: true } })), id);
      await expect(bar.locator(`[data-pane-id="${id}"]`)).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as unknown as { __frames: number[][] }).__frames.length), { timeout: 20_000 }).toBe(60);
      return page.evaluate(() => (window as unknown as { __frames: number[][] }).__frames);
    };
    // Room to spare: a tab opened beside them moves none of the three, on no frame.
    for (const frame of await opened(chats[2]!)) expect(frame.map(Math.round)).toEqual([ok, whole, prices]);

    // And when it runs out the long one alone gives way, a little at a time.
    let last = whole!;
    for (const id of chats.slice(3, 6)) {
      const frames = await opened(id);
      for (const [i, frame] of frames.entries()) {
        expect([Math.round(frame[0]!), Math.round(frame[2]!)], "the short ones stay").toEqual([ok, prices]);
        if (i > 0) expect(frame[1]!, "it only gives way").toBeLessThanOrEqual(frames[i - 1]![1]! + 0.5);
      }
      const now = frames.at(-1)![1]!;
      expect(now).toBeLessThanOrEqual(last);
      last = now;
      if (await bar.getAttribute("data-density") !== "full") break;
    }
    expect(last).toBeLessThan(whole!);
  } finally {
    await deleteTopic(request, long).catch(() => {});
  }
});
