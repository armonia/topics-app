/**
 * THE BAR OVER EVERY PANE (27/12): a board, a file, a diff, the changes of a
 * project, a log, the files of the computer and a terminal keep no row of their
 * own under the title bar. Their commands are on it, and what scrolls passes
 * behind it, with nothing hidden at rest.
 *
 * Tabs at the side, the default.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { appOnThisComputer, clearHome, forgetKey, seedHome } from "./helpers/home-files";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { seedMessage } from "./helpers/seed-messages";
import { sessionKeyOf } from "./helpers/attention";
import { seedProjectInnerChats } from "./helpers/api-fixtures";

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
  "board, by project": { pane: () => ({ id: "__board__", type: "board" }), kept: { ...BOARD, "topics.board.layout": "list" }, ready: '[data-testid="kanban-board"]', command: "board-view-selector" },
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


const OUT = `test-results/shots/${process.env.SHOT_TAG ?? "dopo"}`;
mkdirSync(OUT, { recursive: true });
const PHONES = [{ width: 390, height: 844 }, { width: 375, height: 812 }];
const LONG = Array.from({ length: 24 }, (_, i) => i % 2 === 0
  ? `Domanda ${i / 2 + 1}: a che punto siamo con il listino?`
  : `Risposta ${(i + 1) / 2}. Il listino e' pronto a meta'.\n\n- prima voce da controllare\n- seconda voce da controllare\n\n\`\`\`ts\nconst prezzo = { euro: ${i}, scorta: 3 };\nconsole.log(prezzo);\n\`\`\`\n\nResta da decidere il colore della testata, poi si chiude.`);
let long = "", empty = "";
const cards: string[] = [];

test.beforeAll(async ({ request }) => {
  long = (await createTopic(request, "Listino di primavera")).id;
  empty = (await createTopic(request, "Idee per la vetrina")).id;
  const key = await sessionKeyOf(request, long);
  const t0 = Date.now() - 3_600_000;
  for (let i = 0; i < LONG.length; i++) {
    await seedMessage(request, { sessionKey: key, role: i % 2 ? "assistant" : "user", content: LONG[i]!, timestamp: new Date(t0 + i * 60_000).toISOString() });
  }
});
test.afterAll(async ({ request }) => {
  for (const id of [long, empty]) await deleteTopic(request, id).catch(() => {});
});

const frames = (page: Page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
async function rounded(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const put = () => {
      if (!document.head) return requestAnimationFrame(put);
      const s = document.createElement("style");
      s.textContent = ":root{--sat:47px;--sab:34px;--screen-corner-radius:55px}";
      document.head.appendChild(s);
    };
    put();
  });
}
async function shot(page: Page, name: string, dark: boolean, w: number): Promise<void> {
  await frames(page);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}-${w}-${dark ? "scuro" : "chiaro"}.png`, animations: "disabled" });
}
async function scrollFront(page: Page, top: number): Promise<void> {
  await page.waitForTimeout(1200);
  if (await page.locator('[data-drawer="open"]').count() === 0) await page.mouse.wheel(0, -1);
  await page.evaluate((y) => {
    const list = document.querySelector<HTMLElement>('[data-drawer="open"] .sidebar-column');
    const all = list ? [list] : Array.from(document.querySelectorAll<HTMLElement>('[data-pane-shell][data-pane-visible="1"] *'))
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 4 && el.clientHeight > 100 && el.getBoundingClientRect().left < innerWidth && el.getBoundingClientRect().right > 0);
    all.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    if (all[0]) all[0].scrollTop = y < 0 ? Math.max(0, all[0].scrollHeight - all[0].clientHeight + y) : y;
  }, top);
  await page.waitForTimeout(350);
}
const chatPane = (id: string) => ({ id, type: "chat", topicId: id, title: "" });
async function chat(page: Page, request: APIRequestContext, id: string): Promise<void> {
  await seed(request, [chatPane(id), { id: "__board__", type: "board" }]);
  await page.goto(`${E2E_BASE}/topic/${id}`);
  await expect(page.getByTestId("chat-message-input").first()).toBeVisible({ timeout: 30_000 });
  if (id === long) await expect(page.locator("[data-index]").first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(500);
}
async function keyboard(page: Page, height: number | null): Promise<void> {
  await page.evaluate((h) => {
    const vv = window.visualViewport!;
    Reflect.deleteProperty(vv, "height");
    if (h) Object.defineProperty(vv, "height", { configurable: true, value: h });
    vv.dispatchEvent(new Event("resize"));
  }, height);
  await page.waitForTimeout(400);
}

test.describe("telefono", () => {
  test.use({ hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  for (const size of PHONES) for (const dark of [false, true]) {
    test.describe(`${size.width} ${dark ? "scuro" : "chiaro"}`, () => {
      test.use({ viewport: size, colorScheme: dark ? "dark" : "light" });
      test("chat", async ({ page, request }) => {
        await request.put("/api/ui-state/theme", { data: JSON.stringify(dark ? "dark" : "light"), headers: { "Content-Type": "application/json" } });
        await rounded(page);
        await chat(page, request, empty);
        await shot(page, "chat-vuota", dark, size.width);
        await chat(page, request, long);
        await shot(page, "chat-lunga-fondo", dark, size.width);
        const m = await page.evaluate(() => {
          const box = (s: string) => { const e = Array.from(document.querySelectorAll(s)).find((x) => x.getBoundingClientRect().height > 0); return e ? e.getBoundingClientRect().toJSON() : null; };
          return { vh: innerHeight, header: box(".pane-chrome-bar"), field: box('[data-testid="composer-card"]'), bar: box('[data-testid="mobile-chrome-bar"]'), row: box('[data-testid="chat-work-row"]') };
        });
        console.log(`MISURA ${process.env.SHOT_TAG} ${size.width} ${JSON.stringify(m)}`);
        await scrollFront(page, -700);
        await shot(page, "chat-lunga-scorsa", dark, size.width);
        await scrollFront(page, 0);
        await shot(page, "chat-lunga-cima", dark, size.width);
        await scrollFront(page, -1);
        await page.getByTestId("chat-message-input").first().tap();
        await keyboard(page, size.height - 336);
        await shot(page, "chat-tastiera", dark, size.width);
        await keyboard(page, null);
        await request.post("/api/test/plan-usage", { data: { sevenDay: { utilization: 100, resetsAtMs: Date.now() + 3 * 86_400_000 } } });
        await expect(page.getByTestId("system-notice")).toBeVisible({ timeout: 20_000 });
        await shot(page, "chat-avviso", dark, size.width);
        await chat(page, request, empty);
        await expect(page.getByTestId("system-notice")).toBeVisible({ timeout: 20_000 });
        await shot(page, "chat-vuota-avviso", dark, size.width);
        await request.post("/api/test/plan-usage", { data: { clear: true } });
      });
      test("chat tre in attesa e lista", async ({ page, request }) => {
        await rounded(page);
        const board = boardIdFor(dir);
        const made: string[] = [];
        for (let i = 0; i < 3; i++) {
          const r = await request.post(`${E2E_BASE}/api/boards/${board}/tasks`, { data: { text: `Scegli il colore ${i}`, status: "review", humanAsk: "Blu o verde?", humanAskClass: "visual" } });
          made.push(((await r.json()) as { id: string }).id);
        }
        await chat(page, request, long);
        await page.waitForTimeout(2500);
        await shot(page, "chat-in-attesa", dark, size.width);
        const many: string[] = [];
        for (let i = 0; i < 22; i++) many.push((await createTopic(request, `Fornitore ${i + 1}`)).id);
        await seed(request, [chatPane(long), ...many.map(chatPane)]);
        await page.goto(`${E2E_BASE}/topic/${long}`);
        await expect(page.getByTestId("chat-message-input").first()).toBeVisible({ timeout: 30_000 });
        await page.getByTestId("sidebar-reopen").first().tap();
        await expect(page.locator('[data-sidebar] [role="treeitem"]').nth(12)).toBeVisible();
        await page.waitForTimeout(500);
        await shot(page, "lista-riposo", dark, size.width);
        await scrollFront(page, 90);
        await shot(page, "lista-scorsa", dark, size.width);
        for (const id of many) await deleteTopic(request, id).catch(() => {});
        for (const id of made) await request.delete(`${E2E_BASE}/api/boards/${board}/tasks/${id}`).catch(() => {});
      });
    });
  }
  for (const dark of [false, true]) test.describe(`schermate ${dark ? "scuro" : "chiaro"}`, () => {
    test.use({ viewport: PHONES[0]!, colorScheme: dark ? "dark" : "light" });
    const phone = async (page: Page, request: APIRequestContext) => {
      await request.put("/api/ui-state/theme", { data: JSON.stringify(dark ? "dark" : "light"), headers: { "Content-Type": "application/json" } });
      await rounded(page);
    };
    const both = async (page: Page, name: string, y = 260) => {
      await scrollFront(page, 0);
      await shot(page, `${name}-riposo`, dark, 390);
      await scrollFront(page, y);
      await shot(page, `${name}-scorso`, dark, 390);
    };
    for (const [key, name] of [["board, columns", "bacheca"], ["board, table", "bacheca-tabella"], ["board, by project", "bacheca-elenco"], ["file", "file"], ["diff", "differenze"], ["changes", "modifiche"], ["log", "log"], ["files of the computer", "file-del-computer"]] as const) {
      test(name, async ({ page, request }) => {
        await phone(page, request);
        const scene = SCENES[key]!;
        await open(page, request, { ...scene, ready: scene.ready.replace("kanban-column-body-review", "kanban-board") });
        await page.waitForTimeout(800);
        if (name === "bacheca") {
          await page.getByTestId("kanban-column-body-todo").evaluate((el) => el.scrollIntoView({ inline: "start", block: "nearest", behavior: "instant" }));
          await page.waitForTimeout(500);
        }
        await both(page, name);
        if (name === "bacheca") {
          await page.locator('[data-testid="kanban-column-body-todo"] [data-task-card]').nth(2).tap();
          await expect(page.getByTestId("task-detail-drawer")).toBeVisible();
          await page.waitForTimeout(600);
          await shot(page, "scheda", dark, 390);
        }
      });
    }
    test("chat in un progetto, profilo, consumi, fogli, nuova tab", async ({ page, request }) => {
      await phone(page, request);
      await page.goto("about:blank");
      const inside = (await createTopic(request, "Dentro la ferramenta", { projectPath: dir } as never)).id;
      const key = await sessionKeyOf(request, inside);
      for (let i = 0; i < 12; i++) await seedMessage(request, { sessionKey: key, role: i % 2 ? "assistant" : "user", content: LONG[i]! });
      await seed(request, []);
      await seedProjectPane(request, dir);
      await seedProjectInnerChats(request, dir, [inside]);
      await page.goto("/");
      await expect(page.getByTestId("chat-message-input").first()).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(1200);
      await shot(page, "progetto-chat-riposo", dark, 390);
      await scrollFront(page, -600);
      await shot(page, "progetto-chat-scorsa", dark, 390);
      for (const [id, type, name] of [["__profile__", "profile", "profilo"], ["__dashboard__", "dashboard", "consumi"], ["__agents__", "agents", "agenti"]] as const) {
        await page.goto("about:blank");
        await seed(request, [{ id, type }]);
        await page.goto("/");
        await page.waitForTimeout(2500);
        await both(page, name);
      }
      await page.getByTestId("mobile-chrome-search").first().tap().catch(() => page.keyboard.press("Control+k"));
      await page.waitForTimeout(900);
      await shot(page, "foglio-cerca", dark, 390);
      await page.keyboard.press("Escape");
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-inbox")));
      await page.waitForTimeout(900);
      await shot(page, "foglio-da-guardare", dark, 390);
      await page.goto("about:blank");
      await seed(request, [{ id: "browser:new-shots", type: "browser" }]);
      await page.goto("/");
      await page.waitForTimeout(2500);
      await both(page, "nuova-tab", 120);
      await deleteTopic(request, inside).catch(() => {});
    });
    test("sopra il campo", async ({ page, request }) => {
      await phone(page, request);
      await chat(page, request, long);
      await page.route("**/api/**/messages*", (r) => r.request().method() === "POST" ? r.abort() : r.fallback());
      await page.getByTestId("chat-message-input").first().fill("/status");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(1500);
      await scrollFront(page, -640);
      await shot(page, "chat-risposta-sul-campo", dark, 390);
    });
    test("terminale", async ({ page, request }) => {
      await phone(page, request);
      await page.goto("about:blank");
      const term = await createTerminalSession(request, { name: "Prove", type: "shell" } as never) as unknown as { id: string };
      await seed(request, [{ id: `terminal:${term.id}`, type: "terminal", terminalSessionId: term.id }]);
      await page.goto("/");
      await expect(page.locator(".xterm-rows").first()).toBeVisible({ timeout: 30_000 });
      await page.waitForTimeout(1200);
      await shot(page, "terminale-riposo", dark, 390);
      await page.locator(".xterm-helper-textarea").first().focus();
      await page.keyboard.type("seq 1 120");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(1200);
      await shot(page, "terminale-scorso", dark, 390);
      await deleteTerminalSession(request, term.id).catch(() => {});
    });
  });
  test.describe("fluidita", () => {
    test.use({ viewport: PHONES[0]! });
    test("fotogrammi scorrendo la chat e la lista", async ({ page, request }) => {
      await rounded(page);
      await chat(page, request, long);
      const run = (sel: string) => page.evaluate(async (s) => {
        const el = Array.from(document.querySelectorAll<HTMLElement>(s)).find((x) => x.clientHeight > 0)!;
        const gaps: number[] = [];
        let last = performance.now();
        const max = el.scrollHeight - el.clientHeight;
        for (let i = 0; i < 180; i++) {
          el.scrollTop = Math.abs(((i * 18) % (2 * max)) - max);
          await new Promise((r) => requestAnimationFrame(r));
          const now = performance.now(); gaps.push(now - last); last = now;
        }
        gaps.sort((a, b) => a - b);
        const sum = gaps.reduce((a, b) => a + b, 0);
        return { fps: Math.round(1000 * gaps.length / sum), p50: Math.round(gaps[90]! * 10) / 10, p95: Math.round(gaps[171]! * 10) / 10, max: Math.round(gaps[179]!), over34: gaps.filter((g) => g > 34).length };
      }, sel);
      for (let i = 0; i < 3; i++) console.log(`FLUIDITA ${process.env.SHOT_TAG} chat ${JSON.stringify(await run('[data-testid="chat-message-list"]'))}`);
      await page.goto("about:blank");
      await open(page, request, SCENES["file"]!);
      for (let i = 0; i < 3; i++) console.log(`FLUIDITA ${process.env.SHOT_TAG} file ${JSON.stringify(await run(".cm-scroller"))}`);
    });
  });
});

test.describe("computer", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  for (const dark of [false, true]) test(`chat, file e bacheca ${dark ? "scuro" : "chiaro"}`, async ({ page, request }) => {
    await request.put("/api/ui-state/theme", { data: JSON.stringify(dark ? "dark" : "light"), headers: { "Content-Type": "application/json" } });
    await chat(page, request, long);
    await shot(page, "computer-chat-riposo", dark, 1440);
    await scrollFront(page, -700);
    await shot(page, "computer-chat-scorsa", dark, 1440);
    for (const [key, name] of [["file", "computer-file"], ["board, columns", "computer-bacheca"]] as const) {
      await open(page, request, SCENES[key]!);
      await page.waitForTimeout(800);
      await scrollFront(page, 0);
      await shot(page, `${name}-riposo`, dark, 1440);
      await scrollFront(page, 260);
      await shot(page, `${name}-scorso`, dark, 1440);
    }
  });
});
