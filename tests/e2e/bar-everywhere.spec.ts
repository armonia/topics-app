/**
 * THE BAR OVER EVERY PANE (27/12): a board, a file, a diff, the changes of a
 * project, a log, the files of the computer and a terminal keep no row of their
 * own under the title bar. Their commands are on it, and what scrolls passes
 * behind it, with nothing hidden at rest.
 *
 * Tabs at the side, the default.
 */
import WebSocket from "ws";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { sweepChromeLabels, setTheme, readLabel, BACKDROP_SPREAD_FLOOR } from "./helpers/chrome-contrast";
import { AA_TESTO } from "./helpers/contrast";
import { behindTheBar } from "./helpers/behind-bar";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { appOnThisComputer, clearHome, forgetKey, seedHome } from "./helpers/home-files";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({
  storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "side" }) }] }] },
  viewport: { width: 1440, height: 800 },
});
test.describe.configure({ mode: "default", timeout: 150_000 });

interface SeededPane { id: string; type: string; [key: string]: unknown }
const LINES = 200;
let dir = "";
let owner = "";
let home = "";
const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Prova", "-c", "user.email=prova@example.com", ...args]);
const code = (stock: number) => Array.from({ length: LINES }, (_, i) => `export const prezzo${i} = { euro: ${i}, scorta: ${i % 9 === 3 ? stock : 1} };`).join("\n");

test.beforeAll(async ({ request }) => {
  dir = join(canonicalTmpDir("e2e-bar-everywhere"), "ferramenta");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/prezzi.ts"), code(3));
  writeFileSync(join(dir, "GUIDA.md"), Array.from({ length: 60 }, (_, i) => `## Punto ${i}\n\nCome si prepara un ordine.\n`).join("\n"));
  for (let i = 0; i < 60; i++) writeFileSync(join(dir, `ordine-${i}.txt`), "aperto\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "Listino di partenza");
  for (let i = 0; i < 60; i++) writeFileSync(join(dir, `ordine-${i}.txt`), "chiuso\n");
  writeFileSync(join(dir, "src/prezzi.ts"), code(30));
  owner = (await createTopic(request, "Ferramenta", { projectPath: dir } as never)).id;
  const board = boardIdFor(dir);
  await ensureBoardProject(request, board);
  for (const status of ["todo", "review"]) for (let i = 0; i < 12; i++) {
    const made = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `Ordine ${status} ${i}`, status, description: "Il cliente aspetta." } });
    expect(made.ok(), await made.text()).toBe(true);
  }
  home = seedHome();
  for (let i = 0; i < 60; i++) writeFileSync(join(home, `nota-${i}.txt`), "riga\n".repeat(200));
});
test.afterAll(async ({ request }) => {
  await resetPaneStore(request, []);
  await deleteTopic(request, owner).catch(() => {});
  removeTmpDir(join(dir, ".."));
  clearHome();
});
test.afterEach(() => { forgetKey(); });
// The seed alone says what is open: every tab, layout and choice the scene before left on the device goes.
test.beforeEach(({ page }) => page.addInitScript(() => {
  try {
    for (const key of Object.keys(localStorage)) if (key !== "app-settings") localStorage.removeItem(key);
    localStorage.setItem("topics-mobile-drawer-collapsed", "1");
  } catch { /* about:blank has none */ }
}));

/**
 * Playwright's WebKit refuses the compression the server offers on its sockets
 * («Sec-WebSocket-Extensions header is invalid»): no terminal ever attaches
 * there. The messages of a terminal go through the runner, untouched.
 */
async function carryTerminals(page: Page): Promise<void> {
  await page.routeWebSocket(/\/ws\/terminal\//, (inPage) => {
    const server = new WebSocket(inPage.url());
    server.binaryType = "arraybuffer";
    const early: (string | Uint8Array<ArrayBuffer>)[] = [];
    inPage.onMessage((said) => { const m = typeof said === "string" ? said : new Uint8Array(said); if (server.readyState === WebSocket.OPEN) server.send(m); else early.push(m); });
    server.onopen = () => { for (const m of early.splice(0)) server.send(m); };
    server.onmessage = (e: MessageEvent<string | ArrayBuffer>) => inPage.send(typeof e.data === "string" ? e.data : Buffer.from(e.data));
    server.onclose = () => { void inPage.close(); };
    inPage.onClose(() => server.close());
  });
}
test.beforeEach(async ({ page, browserName }) => { if (browserName === "webkit") await carryTerminals(page); });

const seed = (request: APIRequestContext, panes: SeededPane[]) => seedPaneStore(request, () => ({
  panes: Object.fromEntries(panes.map((p) => [p.id, { openedAt: Date.now(), ...p }])),
  groups: { "group:default": { id: "group:default", paneIds: panes.map((p) => p.id), splitRatio: 1, splitAxis: "horizontal" } },
  projects: {}, groupOrder: ["group:default"], closedStack: [],
}));

async function open(page: Page, request: APIRequestContext, scene: Scene): Promise<void> {
  await page.goto("about:blank");
  await seed(request, scene.inProject ? [] : [scene.pane()]);
  if (scene.inProject) {
    await seedProjectPane(request, dir);
    await seedProjectInnerPanes(request, dir, [scene.pane(), ...(scene.more ?? [])] as never);
  }
  await page.addInitScript((kept) => { try { for (const [k, v] of Object.entries(kept)) localStorage.setItem(k, v); } catch { /* about:blank */ } }, scene.kept ?? {});
  await scene.before?.(page, request);
  await page.goto("/");
  if (scene.computer) await page.getByTestId("home-files-agree").click({ timeout: 20_000 });
  await expect(page.locator(scene.ready).first()).toBeVisible({ timeout: 30_000 });
}

interface Scene {
  pane: () => SeededPane;
  inProject?: boolean;
  /** Other tabs beside it, in a project. */
  more?: SeededPane[];
  computer?: boolean;
  kept?: Record<string, string>;
  before?: (page: Page, request: APIRequestContext) => Promise<unknown>;
  ready: string;
  /** Something that used to stand on a row of its own, and is on the bar now. */
  command: string;
  /** Columns with a head that stays: 36 of head and 12 of air stand between the bar and the first line. */
  headed?: true;
}
const onThisComputer = async (page: Page, request: APIRequestContext) => {
  await appOnThisComputer(page, request, E2E_BASE);
  await page.addInitScript((folder) => localStorage.setItem("home-files:folder", folder), home);
};
const log = Array.from({ length: 300 }, (_, i) => `[dev] ${i} pagina pronta`).join("\n");
const BOARD = { "topics.board.layout": "grid", "topics.board.groupBy": "none", "topics.board.preset": "all" };
const SCENES: Record<string, Scene> = {
  "board, columns": { headed: true, pane: () => ({ id: "__board__", type: "board" }), kept: BOARD, ready: '[data-testid="kanban-column-body-review"]', command: "board-view-selector" },
  "board, table": { pane: () => ({ id: "__board__", type: "board" }), kept: { ...BOARD, "topics.board.layout": "table" }, ready: '[data-testid="board-table-row"]', command: "board-view-selector" },
  "board, by project": { pane: () => ({ id: "__board__", type: "board" }), kept: { ...BOARD, "topics.board.groupBy": "project" }, ready: '[data-testid="board-lane"]', command: "board-view-selector" },
  "board of a project": { headed: true, inProject: true, pane: () => ({ id: "kanban:e2e", type: "kanban", title: "Bacheca" }), kept: BOARD, ready: '[data-testid="kanban-column-body-review"]', command: "board-view-selector" },
  "file": { inProject: true, pane: () => ({ id: "file:e2e-code", type: "file", title: "prezzi.ts", filePath: join(dir, "src/prezzi.ts") }), ready: ".cm-line", command: "file-bar-commands" },
  "diff": { inProject: true, pane: () => ({ id: "file:e2e-diff", type: "file", title: "prezzi.ts", filePath: join(dir, "src/prezzi.ts"), diff: true, diffProjectPath: dir }), ready: ".cm-mergeView .cm-line", command: "file-diff-sides" },
  "changes": { inProject: true, pane: () => ({ id: "git:e2e", type: "git", title: "Modifiche" }), ready: '[data-testid="git-changes"] >> text=ordine-1.txt', command: "git-bar-commands" },
  "log": {
    inProject: true, pane: () => ({ id: "process-log:e2e", type: "process-log", title: "dev", processId: "bar-log" }),
    before: (page) => page.route(/bar-log/, (r) => r.fulfill({ json: { output: log, status: "running", exitCode: null, offset: 300, startedAt: new Date().toISOString() } })),
    ready: '[data-testid="process-log-output"]', command: "process-log-stop",
  },
  "files of the computer": { computer: true, before: onThisComputer, pane: () => ({ id: "__home-files__", type: "home-files" }), ready: '[data-testid="home-files-list"]', command: "home-files-search" },
};

for (const [name, scene] of Object.entries(SCENES)) {
  test(`CHROME-UNDER-04: ${name}, the commands on the bar and the content behind it`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
    await open(page, request, scene);
    await expect(page.locator(`.pane-chrome-bar [data-testid="${scene.command}"]:visible`).first()).toBeVisible();
    await expect(async () => {
      const rest = await behindTheBar(page, 0);
      expect(rest.scrolled, "something to scroll").toBe(0);
      expect(rest.behind, "nothing hidden at rest").toEqual([]);
      expect(rest.first, "the first line rests below the bar").toBeGreaterThanOrEqual(-1);
      // No second row between them: the content begins right after the bar.
      expect(rest.first, "and right after it").toBeLessThanOrEqual(scene.headed ? 72 : 64);
    }).toPass({ timeout: 20_000 });
    let passed: string[] = [];
    for (const by of [30, 60, 90, 120, 160, 220]) {
      passed = (await behindTheBar(page, by)).behind;
      if (passed.length) break;
    }
    expect(passed, "the content passes behind the bar").not.toEqual([]);
    await expect.poll(() => page.locator("[data-split-card][data-content-under]").count(), { message: "and the bar has its veil" }).toBeGreaterThan(0);
  });
}

test("CHROME-UNDER-04b: the head of the table stands right below the bar, at rest over no row and scrolled over the ones that pass", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  await open(page, request, SCENES["board, table"]!);
  const read = () => page.evaluate(() => {
    const foot = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect().bottom;
    const head = document.querySelector('[data-testid="board-table"] [role="row"]')!.getBoundingClientRect();
    const row = document.querySelector('[data-testid="board-table-row"]')!.getBoundingClientRect();
    return { gap: head.top - foot, first: row.top - head.bottom };
  });
  await behindTheBar(page, 0);
  const rest = await read();
  expect(rest.gap, "at rest a breath below the bar").toBeLessThanOrEqual(16);
  expect(rest.first, "and over no row").toBeGreaterThanOrEqual(-1.5);
  await behindTheBar(page, 200);
  const moved = await read();
  expect(Math.abs(moved.gap), "scrolled it stops at the bar").toBeLessThan(2);
  expect(moved.first, "the rows passed behind it").toBeLessThan(-100);
});

test("CHROME-UNDER-04c: no room on the bar, one button opens everything and nothing goes past the edge", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  for (const width of [834, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await open(page, request, { ...SCENES["board, columns"]!, ready: "body" });
    const button = page.getByTestId("board-filters-open");
    await expect(button).toBeVisible({ timeout: 30_000 });
    const box = (await button.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width - 4);
    const cut = await page.locator(".pane-chrome-bar").first().evaluate((bar) => Array.from(bar.querySelectorAll("button, input"))
      .map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0 && r.right > innerWidth + 1).length);
    expect(cut, `${width}: nothing on the bar past the edge`).toBe(0);
    await button.click();
    const sheet = page.getByTestId("board-filters-sheet");
    await expect(sheet.getByTestId("board-view-selector")).toBeVisible();
    await expect(page.getByTestId("filter-token-input").filter({ visible: true })).toHaveCount(1);
    await page.keyboard.press("Escape");
  }
});

test("CHROME-UNDER-04d: inside a project, with little room, the commands leave the name of the page whole", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  await page.setViewportSize({ width: 834, height: 844 });
  for (const [name, scene] of Object.entries({ board: SCENES["board of a project"]!, diff: SCENES.diff! })) {
    await open(page, request, scene);
    await expect(page.locator('[data-testid="title-page-commands"] button:visible').first()).toBeVisible();
    const label = page.locator('.pane-chrome-bar [data-testid="pane-tab-label"]:visible').last();
    await expect.poll(() => label.evaluate((el) => el.clientWidth > 20 && el.scrollWidth <= el.clientWidth + 1), { message: `${name}: its name is not cut` }).toBe(true);
  }
});

test.describe("with the tabs in a strip", () => {
  test.use({ storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition: "top" }) }] }] } });
  test("CHROME-UNDER-04f: the commands take the room the tabs leave, and give it back when tabs open", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
    const alone = SCENES["board of a project"]!;
    const onBar = page.locator('.pane-chrome-bar [data-testid="filter-token-input"]:visible');
    await open(page, request, alone);
    await expect(onBar).toHaveCount(1);
    const files = Array.from({ length: 4 }, (_, i) => ({ id: `file:e2e-${i}`, type: "file", title: `ordine-${i}.txt`, filePath: join(dir, `ordine-${i}.txt`) }));
    await open(page, request, { ...alone, more: files });
    await expect(page.getByTestId("board-filters-open")).toBeVisible();
    await expect(onBar).toHaveCount(0);
  });

  for (const dark of [false, true]) test(`CHROME-UNDER-02c-${dark ? "dark" : "light"}: nothing is read in the gap between two tabs while the page goes by`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-02" });
    const files = Array.from({ length: 3 }, (_, i) => ({ id: `file:e2e-${i}`, type: "file", title: `ordine-${i}.txt`, filePath: join(dir, `ordine-${i}.txt`) }));
    await open(page, request, { ...SCENES.log!, more: files });
    await setTheme(page, dark);
    await page.mouse.move(4, 700);
    const gaps = await page.locator('.pane-chrome-bar [data-command-row="strip"] [data-tab-list]').last().evaluate((list) => {
      const tabs = Array.from(list.querySelectorAll('[role="tab"]')).map((t) => t.getBoundingClientRect());
      return tabs.slice(1).map((t, i) => ({ x: tabs[i]!.right, y: t.top + 3, width: t.left - tabs[i]!.right, height: t.height - 6 }));
    });
    expect(gaps.length).toBe(3);
    const scrollTo = (top: number) => page.getByTestId("process-log-output").evaluate((el, y) => {
      const box = el.closest<HTMLElement>(".under-chrome-scroll") ?? el.querySelector<HTMLElement>(".under-chrome-scroll") ?? (el as HTMLElement);
      box.scrollTop = y;
      return new Promise<number>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(box.scrollTop))));
    }, top);
    const shoot = () => Promise.all(gaps.map(async (clip) => (await page.screenshot({ clip, animations: "disabled" })).toString("base64")));
    await scrollTo(0);
    const rest = await shoot();
    let most = 0;
    for (let top = 200; top < 224; top += 4) {
      expect(await scrollTo(top), "the log scrolls").toBe(top);
      const passing = await shoot();
      // The most any pixel of a gap moved from what it is at rest, of 255.
      most = Math.max(most, await page.evaluate(async ([a, b]) => {
        const read = async (png: string) => {
          const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
          const ctx = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height }).getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, img.width, img.height).data;
        };
        let far = 0;
        for (let g = 0; g < a!.length; g++) {
          const [p, q] = [await read(a![g]!), await read(b![g]!)];
          for (let i = 0; i < p.length; i++) far = Math.max(far, Math.abs(p[i]! - q[i]!));
        }
        return far;
      }, [rest, passing]));
    }
    console.log(`[GAP ${dark ? "dark" : "light"}] ${most}`);
    expect(most, "levels, of 255, a gap moves by").toBeLessThanOrEqual(16);
    await scrollTo(0);
    expect(await page.locator('.pane-chrome-bar [data-command-row="strip"] [role="tab"]').last().evaluate((t) => getComputedStyle(t).boxShadow), "at rest there is no veil").toBe("none");
  });
});

test("CHROME-UNDER-04e: a card dragged to the top of a scrolled column brings the column back up", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  await open(page, request, SCENES["board, columns"]!);
  const body = page.getByTestId("kanban-column-body-todo");
  await body.evaluate((el) => { el.scrollTop = 700; });
  const head = page.getByTestId("kanban-column-todo").locator(".under-chrome-column-head");
  const bar = (await page.locator(".pane-chrome-bar").first().boundingBox())!;
  const at = (await head.boundingBox())!;
  expect(at.y, "the head of the column stands below the bar").toBeGreaterThanOrEqual(bar.y + bar.height);
  // What is painted there, transparent layers for the pointer aside: the head first, then the cards.
  const stack = await page.evaluate(({ x, y }) => document.elementsFromPoint(x, y).map((el) => el.closest(".under-chrome-column-head") ? "head" : el.closest('[data-testid^="kanban-column-body"]') ? "card" : el.className || el.tagName), { x: at.x + at.width / 2, y: at.y + at.height / 2 });
  expect(stack.filter((s) => s === "head" || s === "card")[0], `over the cards: ${stack.join(" | ").slice(0, 600)}`).toBe("head");
  const from = await body.evaluate((el) => {
    const seen = Array.from(el.querySelectorAll("[data-task-card]")).map((c) => c.getBoundingClientRect()).find((r) => r.top > 200 && r.top < 560)!;
    return { x: seen.left + 60, y: seen.top + 12 };
  });
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y - 12, { steps: 4 });
  await page.mouse.move(from.x + 8, at.y + at.height + 8, { steps: 12 });
  await expect.poll(async () => {
    await page.mouse.move(from.x + 8 + Math.random() * 2, at.y + at.height + 8);
    return body.evaluate((el) => el.scrollTop);
  }, { timeout: 20_000 }).toBeLessThan(150);
  await page.keyboard.press("Escape");
  await page.mouse.up();
});

for (const dark of [false, true]) {
  test(`CHROME-UNDER-04g-${dark ? "dark" : "light"}: a coloured button going by behind the head of a column does not tint its name`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
    await open(page, request, SCENES["board of a project"]!);
    await setTheme(page, dark);
    const column = page.getByTestId("kanban-column-review");
    const body = page.getByTestId("kanban-column-body-review");
    const approve = body.getByRole("button", { name: /^Approva/ }).first();
    await expect(approve).toBeVisible({ timeout: 20_000 });
    const head = (await column.locator(".under-chrome-column-head").boundingBox())!;
    const clip = { x: head.x + 4, y: head.y + 4, width: Math.min(head.width - 8, 420), height: head.height - 8 };
    await page.mouse.move(4, 700);
    const shoot = async () => {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      return (await page.screenshot({ clip, animations: "disabled" })).toString("base64");
    };
    const rest = await shoot();
    await approve.evaluate((el, middle) => {
      const r = el.getBoundingClientRect();
      el.closest<HTMLElement>('[data-testid^="kanban-column-body"]')!.scrollTop += r.top + r.height / 2 - middle;
    }, head.y + head.height / 2);
    const behind = (await approve.boundingBox())!;
    expect(Math.abs(behind.y + behind.height / 2 - (head.y + head.height / 2)), "the button is behind the head").toBeLessThan(4);
    const passing = await shoot();
    // How much colour each pixel gained: the widest gap between its red, green and blue.
    const tint = await page.evaluate(async (shots) => {
      const [a, b] = await Promise.all(shots.map(async (png) => {
        const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const cv = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
        const ctx = cv.getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, img.width, img.height).data;
      }));
      const saturation = (px: Uint8ClampedArray, i: number) => Math.max(px[i]!, px[i + 1]!, px[i + 2]!) - Math.min(px[i]!, px[i + 1]!, px[i + 2]!);
      let most = 0;
      for (let i = 0; i < a!.length; i += 4) most = Math.max(most, saturation(b!, i) - saturation(a!, i));
      return most;
    }, [rest, passing]);
    console.log(`[TINT ${dark ? "dark" : "light"}] ${tint}`);
    expect(tint, "levels of colour, of 255, gained by the head").toBeLessThanOrEqual(6);
  });
}

test("CHROME-UNDER-04j: between the bar and the head of a column no slice of a card is read", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-04" });
  await open(page, request, SCENES["board, columns"]!);
  const body = page.getByTestId("kanban-column-body-todo");
  const head = (await page.getByTestId("kanban-column-todo").locator(".under-chrome-column-head").boundingBox())!;
  const bar = (await page.locator(".pane-chrome-bar").first().boundingBox())!;
  const clip = { x: head.x + 8, y: bar.y + bar.height + 1, width: head.width - 16, height: head.y - bar.y - bar.height - 3 };
  expect(clip.height, "the air of the board").toBeGreaterThan(6);
  await page.mouse.move(4, 700);
  const seen: string[] = [];
  for (const top of [300, 317, 334, 351]) {
    expect(await body.evaluate((el, y) => { el.scrollTop = y; return el.scrollTop; }, top)).toBe(top);
    await expect.poll(() => page.locator("[data-split-card][data-content-under]").count()).toBeGreaterThan(0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    seen.push((await page.screenshot({ clip, animations: "disabled" })).toString("base64"));
  }
  expect(new Set(seen).size, "the same picture wherever the cards are").toBe(1);
});

test("CHROME-UNDER-01d: in a file the cursor, a found word and the line numbers never stop behind the bar", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
  await open(page, request, SCENES.file!);
  const foot = await page.locator(".pane-chrome-bar").first().evaluate((el) => el.getBoundingClientRect().bottom);
  await page.locator(".cm-line").nth(4).click();
  for (let i = 0; i < 70; i++) await page.keyboard.press("ArrowDown");
  for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowUp");
  const caret = () => page.locator(".cm-cursor-primary").first().evaluate((el) => el.getBoundingClientRect().top);
  await expect.poll(caret, { message: "the cursor going up stops below the bar" }).toBeGreaterThanOrEqual(foot - 1);
  const rows = await page.evaluate(() => {
    const active = document.querySelector(".cm-activeLine")!.getBoundingClientRect();
    const number = document.querySelector(".cm-lineNumbers .cm-activeLineGutter")!.getBoundingClientRect();
    return Math.abs(active.top - number.top);
  });
  expect(rows, "a line and its number stand together").toBeLessThan(2);
  await page.keyboard.press(process.platform === "darwin" ? "ControlOrMeta+f" : "Control+f");
  await page.getByTestId("find-bar").locator("input").first().fill("prezzo150 ");
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => {
    const line = Array.from(document.querySelectorAll(".cm-line")).find((l) => l.textContent!.includes("prezzo150 "));
    const field = document.querySelector('[data-testid="find-bar"]')!.getBoundingClientRect();
    return line ? line.getBoundingClientRect().top - field.bottom : -999;
  }), { message: "the found word is below the find field" }).toBeGreaterThanOrEqual(0);
});

test("CHROME-UNDER-05: a terminal's history goes on behind the bar, its grid stays whole below it", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-05" });
  const session = await createTerminalSession(request, { cwd: dir, name: "Prova" });
  try {
    await open(page, request, { pane: () => ({ id: `terminal:${session.id}`, type: "terminal" }), ready: ".xterm-rows > div", command: "" });
    const read = () => page.evaluate(() => {
      const foot = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect().bottom;
      const rows = Array.from(document.querySelectorAll<HTMLElement>(".xterm-rows > div"));
      const strip = document.querySelector<HTMLElement>('[data-testid="terminal-history"]')!;
      const above = Array.from(strip.children) as HTMLElement[];
      return {
        rows: rows.length, first: rows[0]!.textContent!.trim(), firstTop: rows[0]!.getBoundingClientRect().top - foot,
        last: rows.at(-1)!.getBoundingClientRect().bottom, pane: strip.parentElement!.getBoundingClientRect().bottom,
        above: above.map((r) => r.textContent!.trim()), gap: above.length ? rows[0]!.getBoundingClientRect().top - above.at(-1)!.getBoundingClientRect().bottom : 0,
        text: rows.map((r) => r.textContent!.trimEnd()).join("\n"),
      };
    });
    const type = async (text: string) => { await page.locator(".xterm-helper-textarea").first().focus(); await page.keyboard.type(text); await page.keyboard.press("Enter"); };
    await expect.poll(async () => (await read()).text.trim().length, { timeout: 20_000 }).toBeGreaterThan(0);
    const fresh = await read();
    expect(fresh.above, "a new shell has nothing behind the bar").toEqual([]);
    expect(fresh.firstTop, "its first row is whole").toBeGreaterThanOrEqual(0);

    await type("for i in $(seq 1 120); do echo riga-$i; done; echo fine-elenco");
    await expect.poll(async () => (await read()).text, { timeout: 20_000 }).toMatch(/riga-120\nfine-elenco/);
    const full = await read();
    const number = (row: string) => Number(row.replace("riga-", ""));
    expect(full.rows, "the program's screen has the same rows").toBe(fresh.rows);
    expect(number(full.above.at(-1)!), "the row behind the bar is the one right before the first").toBe(number(full.first) - 1);
    expect(Math.abs(full.gap), "with no step between them").toBeLessThan(1.5);
    expect(full.last, "the last row is on screen").toBeLessThanOrEqual(full.pane);

    await page.locator(".xterm-screen").hover();
    await page.mouse.wheel(0, -600);
    await expect.poll(async () => number((await read()).first)).toBeLessThan(number(full.first));
    const back = await read();
    expect(number(back.above.at(-1)!), "scrolled back too").toBe(number(back.first) - 1);

    await page.mouse.wheel(0, 6000);
    await type("vim -u NONE -N src/prezzi.ts");
    await expect.poll(async () => (await read()).first, { timeout: 20_000 }).toContain("prezzo0 ");
    const whole = await read();
    expect(whole.above, "a program on the whole screen has nothing behind the bar").toEqual([]);
    expect(whole.firstTop, "and its first row is not covered").toBeGreaterThanOrEqual(0);
    expect(whole.rows).toBe(fresh.rows);
    await type(":q");
    await expect.poll(async () => (await read()).above.length, { timeout: 20_000, message: "back from it, the history is there again" }).toBeGreaterThan(0);
  } finally {
    await deleteTerminalSession(request, session.id);
  }
});

/** The words of the page's commands: every leaf with text on the bar, the title aside. */
const COMMAND_WORDS = '[data-testid="title-page-commands"] :is(span, button, a):not(:has(*))';
const BEHIND = ["board, table", "file", "log", "terminal"] as const;
for (const dark of [true, false]) for (const name of BEHIND) {
  test(`CHROME-UNDER-02b-${dark ? "dark" : "light"}: ${name}, the words of the bar stay readable over what passes behind them`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-02" });
    const session = name === "terminal" ? await createTerminalSession(request, { cwd: dir, name: "Prova" }) : null;
    const shell: Scene = { pane: () => ({ id: `terminal:${session?.id}`, type: "terminal" }), ready: ".xterm-rows > div", command: "" };
    try {
      const scene = name === "terminal" ? shell : SCENES[name]!;
      await open(page, request, scene);
      if (name === "terminal") {
        await page.locator(".xterm-helper-textarea").first().focus();
        await page.keyboard.type("for i in $(seq 1 200); do [ $((i % 8)) -lt 4 ] && echo || echo \"riga $i ################################################################\"; done");
        await page.keyboard.press("Enter");
        await expect(page.locator(".xterm-rows")).toContainText("riga 199 ", { timeout: 20_000 });
      } else {
        // From the top in small steps: a short table ends soon, and at its end nothing moves any more.
        await expect.poll(async () => (await behindTheBar(page, 100)).scrolled, { timeout: 20_000 }).toBeGreaterThan(90);
        await behindTheBar(page, 0);
      }
      await setTheme(page, dark);
      const sweep = await sweepChromeLabels(page, {
        bar: page.locator(".pane-chrome-bar").first(), body: page.locator('[data-pane-shell][data-pane-visible="1"]').last(), dark,
        offsets: 8, wheelStep: name === "terminal" ? 45 : -18, labels: '.pane-chrome-bar [data-testid="pane-tab-label"]:visible',
      });
      const words: string[] = [];
      const pale: string[] = [];
      for (const word of await page.locator(COMMAND_WORDS).all()) {
        const box = await word.boundingBox();
        if (!box || box.width < 8 || box.x + box.width > page.viewportSize()!.width || !(await word.textContent())?.trim()) continue;
        const { ratio } = await readLabel(page, word, box);
        const said = `${(await word.textContent())!.trim().slice(0, 14)} ${ratio.toFixed(2)}`;
        words.push(said);
        if (ratio < AA_TESTO) pale.push(said);
      }
      console.log(`[BAR ${name} ${dark ? "dark" : "light"}] title ${sweep.worst!.ratio.toFixed(2)}:1, spread ${Math.max(sweep.spread, sweep.spreadBarra).toFixed(4)}; ${words.join(" | ")}`);
      expect(Math.max(sweep.spread, sweep.spreadBarra), `${name}: something moves behind the bar`).toBeGreaterThan(BACKDROP_SPREAD_FLOOR);
      expect(pale, `${name}: the words of the commands keep AA`).toEqual([]);
      expect(sweep.worst!.ratio, `${name}: the title keeps AA`).toBeGreaterThanOrEqual(AA_TESTO);
    } finally { if (session) await deleteTerminalSession(request, session.id); }
  });
}
