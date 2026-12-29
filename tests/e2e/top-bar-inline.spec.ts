/**
 * THE TOP BAR, MEASURED (26/12): the commands of the title come right after its
 * words, a browser says its page and its address, and what scrolls in ANY tab
 * that can passes under the bar.
 *
 * Tabs at the side, the default: the window's title is the tab in front.
 */
import { createServer, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, resetPaneStore, seedPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { AA_TESTO } from "./helpers/contrast";
import { sweepChromeLabels, setTheme, BACKDROP_SPREAD_FLOOR } from "./helpers/chrome-contrast";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { longChat } from "./helpers/long-chat";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
const tabsAt = (tabsPosition: string) => ({ cookies: [], origins: [{ origin: E2E_BASE, localStorage: [{ name: "app-settings", value: JSON.stringify({ tabsPosition }) }] }] });
test.use({ storageState: tabsAt("side"), viewport: { width: 1440, height: 900 } });
test.describe.configure({ mode: "default", timeout: 120_000 });

const NAMES = {
  short: "Resto",
  medium: "Rimborsi dei clienti di dicembre",
  long: "Confronto fra i preventivi dei tre fornitori per il nuovo magazzino di Bari, con tempi di consegna, garanzie e penali",
} as const;
const PAGE_NAME = "Listino di primavera del negozio";

const title = (page: Page) => page.locator('[data-testid="cell-title-tab"] [role="tab"]');
const bar = (page: Page) => page.locator(".pane-chrome-bar").first();

interface SeededPane { id: string; type: string; [key: string]: unknown }
const seed = (request: APIRequestContext, panes: SeededPane[]) => seedPaneStore(request, () => ({
  panes: Object.fromEntries(panes.map((p) => [p.id, { openedAt: Date.now(), ...p }])),
  groups: { "group:default": { id: "group:default", paneIds: panes.map((p) => p.id), splitRatio: 1, splitAxis: "horizontal" } },
  projects: {}, groupOrder: ["group:default"], closedStack: [],
}));

/** From the end of the words to the first thing after them, and to the last. */
const spacing = (tab: Locator) => tab.evaluate((el) => {
  const box = (sel: string) => el.querySelector(sel)?.getBoundingClientRect();
  const words = box(".tab-words") ?? box('[data-testid="pane-tab-label"]')!;
  const extras = box(".tab-extras");
  const slot = box('[data-testid="pane-tab-slot"]')!;
  const own = el.getBoundingClientRect();
  return { gap: (extras ?? slot).left - words.right, after: extras ? slot.left - extras.right : null, tail: own.right - slot.right, width: own.width, cut: slot.right > own.right + 0.5 };
});

let hub: FakeHub;
let site: Server;
let origin = "";
let project = "";
const ids: Record<string, string> = {};

test.beforeAll(async ({ request }) => {
  hub = await startFakeHub(undefined, { context: true });
  site = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end("<body><h1>Listino</h1></body>"); });
  await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
  origin = `http://localhost:${(site.address() as { port: number }).port}`;
  for (const [key, name] of Object.entries(NAMES)) ids[key] = (await createTopic(request, name, { provider: "claude-code" })).id;
  ids.chat = (await longChat(request, "Fatture di dicembre", 24)).id;
  project = join(canonicalTmpDir("e2e-top-bar"), "sito-armonia");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "prezzi.ts"), Array.from({ length: 200 }, (_, i) => `export const prezzo${i} = ${i};`).join("\n"));
});
test.afterAll(async ({ request }) => {
  await hub.close();
  site.close();
  await resetPaneStore(request, []);
  for (const id of Object.values(ids)) await deleteTopic(request, id).catch(() => {});
  removeTmpDir(join(project, ".."));
});

/** The page goes away before its tabs are seeded: on the way out it writes its own over them. */
const leave = (page: Page) => page.goto("about:blank");
// The tabs come from the seed alone: WebKit keeps the browser's own copy of the last ones ahead of it.
test.beforeEach(({ page }) => page.addInitScript((key) => { try { localStorage.removeItem(key); } catch { /* about:blank has none */ } }, "pane-store-v2"));

test("LAYOUT-TITLE-01d: the commands come right after the words, the same step at every width", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-01" });
  const cases: [string, SeededPane][] = [
    ...(["short", "medium", "long"] as const).map((k): [string, SeededPane] => [k, { id: ids[k]!, type: "chat", topicId: ids[k]! }]),
    ["browser", { id: "browser:e2e-inline", type: "browser", title: PAGE_NAME, titleSource: "user", url: `${origin}/negozio/listino` }],
    ["board", { id: "__board__", type: "board" }],
    ["page", { id: "__dashboard__", type: "dashboard" }],
  ];
  for (const [name, pane] of cases) {
    await leave(page);
    await seed(request, [pane]);
    for (const width of [1440, 900]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/");
      await expect(title(page)).toHaveAttribute("data-pane-id", pane.id, { timeout: 20_000 });
      await page.mouse.move(width - 4, 890);
      const rest = await spacing(title(page));
      expect(rest.gap, `${name} at ${width}: words, one step, commands`).toBeCloseTo(8, 0);
      if (rest.after !== null) expect(rest.after, `${name} at ${width}: one step between the commands`).toBeCloseTo(8, 0);
      expect(rest.tail, `${name} at ${width}: the tab ends with its commands`).toBeCloseTo(6, 0);
      expect(rest.cut, `${name} at ${width}: a long name is cut, never the commands`).toBe(false);
      await title(page).hover();
      await expect(title(page).getByTestId("pane-tab-close")).toBeVisible();
      const hovered = await spacing(title(page));
      expect(hovered.width, `${name} at ${width}: the pointer changes no width`).toBeCloseTo(rest.width, 1);
    }
  }
});

test("BROWSER-TAB-ADDRESS-01: the name and the address together, the address gives way first", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "BROWSER-TAB-ADDRESS-01" });
  const url = `${origin}/negozio/listino/primavera/trapani-a-colonna`;
  const pane = { id: "browser:e2e-address", type: "browser", title: PAGE_NAME, titleSource: "user", url };
  const words = (tab: Locator) => tab.evaluate((el) => {
    const label = el.querySelector('[data-testid="pane-tab-label"]') as HTMLElement;
    const address = el.querySelector('[data-testid="pane-tab-address"]') as HTMLElement | null;
    const line = label.getBoundingClientRect();
    return {
      nameCut: label.scrollWidth - label.clientWidth > 1,
      // Off its line the address is hidden by the box, whole.
      address: address && Math.abs(address.getBoundingClientRect().top - line.top) < 2 ? address.getBoundingClientRect().width : 0,
      addressCut: !!address && address.scrollWidth - address.clientWidth > 1,
      quieter: !!address && getComputedStyle(address).color !== getComputedStyle(label).color,
    };
  });
  await leave(page);
  await seed(request, [pane]);
  await page.goto("/");
  await expect(title(page).getByTestId("pane-tab-address")).toHaveText(url, { timeout: 20_000 });
  const wide = await words(title(page));
  expect(wide).toMatchObject({ nameCut: false, addressCut: false, quieter: true });

  // Narrower and narrower: never a name cut while any of the address shows.

  for (let width = 900; width >= 770; width -= 26) {
    await page.setViewportSize({ width, height: 700 });
    const now = await words(title(page));
    if (now.address > 0) expect(now.nameCut, `${width}: the name is whole while the address shows`).toBe(false);

  }

  // One thing said twice is said once, and a page with no name says its address.
  await leave(page);
  await seed(request, [{ ...pane, title: new URL(origin).host, url: `${origin}/` }]);
  await page.goto("/");
  await expect(title(page).getByTestId("pane-tab-label")).toHaveText(new URL(origin).host, { timeout: 20_000 });
  await expect(title(page).getByTestId("pane-tab-address")).toHaveCount(0);
});

test.describe("tabs on top", () => {
  test.use({ storageState: tabsAt("top") });
  test("BROWSER-TAB-ADDRESS-01b: in the strip the active tab says both, the others their name", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-TAB-ADDRESS-01" });
    const front = { id: "browser:e2e-front", type: "browser", title: "Listino", titleSource: "user", url: `${origin}/negozio/listino` };
    const other = { id: "browser:e2e-other", type: "browser", title: "Ordini", titleSource: "user", url: `${origin}/negozio/ordini` };
    const third = { ...other, id: "browser:e2e-third", title: "Resi", url: `${origin}/negozio/resi` };
    await leave(page);
    await seed(request, [front, other, third]);
    await page.goto("/");
    const tab = (id: string) => page.locator(`[role="tab"][data-pane-id="${id}"]`);
    await tab(front.id).click();
    await expect(tab(front.id)).toHaveAttribute("data-active", "true");
    await expect(tab(front.id).getByTestId("pane-tab-address")).toHaveText(front.url);
    await expect(tab(other.id).getByTestId("pane-tab-address")).toHaveCount(0);
    // The width is the name's (LAYOUT-TABS-01), 200 for a page with a short one: the address takes what is left of it.
    await expect.poll(async () => Math.round((await tab(front.id).boundingBox())!.width)).toBe(200);
    await tab(other.id).click();
    await expect(tab(other.id)).toHaveAttribute("data-active", "true");
    expect(Math.round((await tab(front.id).boundingBox())!.width), "a change of tab moves no width").toBe(200);
    await tab(front.id).click();
    await expect(tab(front.id).getByTestId("pane-tab-address")).toHaveText(front.url);
    const seen = await tab(front.id).evaluate((el) => {
      const name = el.querySelector<HTMLElement>('[data-testid="pane-tab-label"]')!;
      const address = el.querySelector<HTMLElement>('[data-testid="pane-tab-address"]')!;
      return { nameCut: name.scrollWidth > name.clientWidth + 1, beside: Math.abs(address.getBoundingClientRect().top - name.getBoundingClientRect().top) < 2 };
    });
    expect(seen).toEqual({ nameCut: false, beside: true });
  });
});

/** Scrolls the pane in front and reads what is behind the bar, on the pixels' own order: `elementsFromPoint` honours every clip. */
async function behindTheBar(page: Page, by: number): Promise<{ scrolled: number; behind: string[]; first: number }> {
  await page.evaluate((top) => {
    const cells = Array.from(document.querySelectorAll('[data-pane-shell][data-pane-visible="1"]'));
    const scrollers = cells.flatMap((c) => Array.from(c.querySelectorAll<HTMLElement>("*")))
      .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 4 && el.clientHeight > 100);
    scrollers.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    const el = scrollers[0];
    document.querySelectorAll("[data-e2e-scroller]").forEach((n) => n.removeAttribute("data-e2e-scroller"));
    if (!el) return;
    el.setAttribute("data-e2e-scroller", "");
    el.scrollTop = top;
  }, by);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>("[data-e2e-scroller]");
    if (!scroller) return { scrolled: -1, behind: [], first: NaN };
    const bar = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect();
    const own = scroller.getBoundingClientRect();
    const found = new Set<string>();
    for (let x = own.left + 12; x < own.right - 12; x += 24) {
      for (const y of [bar.top + 8, bar.top + bar.height / 2, bar.bottom - 8]) {
        for (const el of document.elementsFromPoint(x, y)) {
          if (el === scroller || !scroller.contains(el)) continue;
          if (Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) found.add(el.textContent!.trim().slice(0, 40));
        }
      }
    }
    // The first line of text of the pane, wherever it is.
    const walker = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
    let first = Infinity;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent!.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const r = range.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) first = Math.min(first, r.top - bar.bottom);
    }
    return { scrolled: scroller.scrollTop, behind: [...found], first };
  });
}

const PAGES: [string, SeededPane, number?][] = [
  ["dashboard", { id: "__dashboard__", type: "dashboard" }],
  ["profile", { id: "__profile__", type: "profile" }, 200],
  ["processes", { id: "__processes__", type: "processes" }],
  ["accounts", { id: "__accounts__", type: "accounts" }],
  ["agents", { id: "__agents__", type: "agents" }, 300],
  ["automations", { id: "__automations__", type: "automations" }, 260],
  ["system", { id: "__system-page__", type: "system-page" }, 300],
  ["features", { id: "__features__", type: "features" }],
  ["new tab", { id: "browser:e2e-blank", type: "browser" }, 420],
];

test("CHROME-UNDER-01: what scrolls passes under the bar in every page of the app, and rests below it", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
  // The System page alone has nothing to say on a healthy machine.
  await page.route("**/api/system/agents-health*", (route) => route.fulfill({ json: {
    problems: Array.from({ length: 12 }, (_, i) => ({ id: `job-without-agent:j${i}`, type: "job-without-agent", severity: "warning", sentence: `Il lavoro delle ${i + 6}:00 non ha un agente.`, destination: { section: "jobs", ref: `j${i}` } })), count: 12, types: [],
  } }));
  for (const [name, pane, height] of PAGES) {
    await page.setViewportSize({ width: 1440, height: height ?? 500 });
    await leave(page);
    await seed(request, [pane]);
    await page.goto("/");
    await expect(title(page)).toHaveAttribute("data-pane-id", pane.id, { timeout: 20_000 });
    await expect.poll(async () => (await behindTheBar(page, 0)).scrolled, { timeout: 20_000, message: `${name}: nothing to scroll at this height` }).toBe(0);
    // Asked again while the page is still being drawn: its data can replace what scrolls between two readings.
    await expect(async () => {
      const rest = await behindTheBar(page, 0);
      expect(rest.behind, `${name}: nothing hidden at rest`).toEqual([]);
      expect(rest.first, `${name}: the first line rests below the bar`).toBeGreaterThanOrEqual(-1);
    }).toPass({ timeout: 10_000 });
    const veil = () => page.locator("[data-split-card]").first().evaluate((el) => Number(getComputedStyle(el, "::after").opacity));
    const fill = () => title(page).evaluate((el) => getComputedStyle(el).backgroundColor);
    await page.mouse.move(1000, 150);
    expect(await fill(), `${name}: at rest the title has no fill`).toBe("rgba(0, 0, 0, 0)");
    expect(await veil(), `${name}: at rest there is no veil`).toBe(0);

    // Somewhere on the way a line of text is behind the bar. Swept again while the page is still being drawn, as above.
    await expect(async () => {
      let passed: string[] = [];
      for (const by of [20, 40, 60, 90, 120, 160]) {
        const now = await behindTheBar(page, by);
        if (now.behind.length > 0) { passed = now.behind; break; }
      }
      expect(passed, `${name}: the content passes under the bar`).not.toEqual([]);
    }).toPass({ timeout: 10_000 });
    // One veil over the whole row, never a card of the title's own: a card cuts the words where it ends.
    await expect.poll(veil, { message: `${name}: with text behind it the row has its veil` }).toBe(1);
    expect(await fill(), `${name}: and the title has no box`).toBe("rgba(0, 0, 0, 0)");
    await behindTheBar(page, 0);
    await expect.poll(veil, { message: `${name}: and bare again at the top` }).toBe(0);
  }
});

test("CHROME-UNDER-03: a page's commands stand on the title row, its name is written once, and nothing of it stays over the text", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-03" });
  await seed(request, [{ id: "__dashboard__", type: "dashboard" }]);
  const state = page.getByTestId("hub-usage-live");
  for (const width of [1440, 900]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/");
    await expect(page.getByTestId("title-page-commands").getByTestId("hub-usage-live")).toBeVisible({ timeout: 20_000 });
    const [name, commands, row] = await Promise.all([title(page), state, page.getByTestId("cell-title-row")].map((l) => l.boundingBox()));
    const middle = (b: typeof name) => b!.y + b!.height / 2;
    expect(Math.abs(middle(name) - middle(commands)), `${width}: one row`).toBeLessThan(2);
    expect(commands!.x, `${width}: after the name`).toBeGreaterThan(name!.x + name!.width);
    expect(row!.x + row!.width - (commands!.x + commands!.width), `${width}: at the end of the row`).toBeLessThanOrEqual(8);
    // Its name is on the title alone: in the page it is for who listens to it.
    const names = await page.locator('[data-testid="dashboard-pane"] h1').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    expect(names.every((w) => w <= 1), `${width}: the name is not written again`).toBe(true);
    await behindTheBar(page, 160);
    const stuck = await page.locator('[data-testid="dashboard-pane"] *').evaluateAll((els) => els.filter((el) => /sticky|fixed/.test(getComputedStyle(el).position)).length);
    expect(stuck, `${width}: no second bar`).toBe(0);
  }
  // No title row for them on a phone: the first row of the page, which scrolls with it.
  await page.setViewportSize({ width: 375, height: 700 });
  await expect(page.locator('[data-testid="dashboard-pane"] [data-testid="page-commands"]').getByTestId("hub-usage-live")).toBeVisible();
  await expect(state).toHaveCount(1);
});

test("LAYOUT-TITLE-01e: a browser's signal at rest stands where its dots come up", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "LAYOUT-TITLE-01" });
  // Its page never answers: the tab goes on loading.
  await page.routeWebSocket(/\/ws\/browser\//, () => {});
  await seed(request, [{ id: "browser:e2e-signal", type: "browser", title: PAGE_NAME, titleSource: "user", url: `${origin}/negozio/listino` }]);
  await page.goto("/");
  const signal = title(page).locator(".tab-slot-signal > *").first();
  await expect(signal).toBeVisible({ timeout: 20_000 });
  const words = (await title(page).locator(".tab-words").boundingBox())!;
  const at = (await signal.boundingBox())!;
  const dots = (await title(page).getByTestId("browser-tab-menu").boundingBox())!;
  expect(at.x - (words.x + words.width), "one step from the address").toBeLessThanOrEqual(12);
  expect(Math.abs(at.x + at.width / 2 - (dots.x + dots.width / 2)), "one place for the two").toBeLessThan(2);
});

test("CHROME-UNDER-01b: a chat passes under the bar, in a project too", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
  const inside = await longChat(request, "Orari del negozio", 24);
  ids.inside = inside.id;
  await request.patch(`${E2E_BASE}/api/topics/${inside.id}`, { data: { projectPath: project } });
  const scenes: [string, () => Promise<void>][] = [
    ["alone", () => seed(request, [{ id: ids.chat!, type: "chat", topicId: ids.chat! }])],
    ["in a project", async () => {
      await resetPaneStore(request, []);
      await seedProjectPane(request, project);
      await seedProjectInnerPanes(request, project, [], [inside.id]);
    }],
  ];
  for (const [name, stage] of scenes) {
    await leave(page);
    await stage();
    await page.goto("/");
    await expect(page.getByTestId("chat-message-list").first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await behindTheBar(page, 700)).behind.length, { timeout: 15_000, message: `a chat ${name}: text behind the bar` }).toBeGreaterThan(0);
  }
});

test("CHROME-UNDER-01c: a pane that opens on a row of commands keeps it below the bar", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
  const session = await createTerminalSession(request, { cwd: "/tmp", name: "Prova" });
  const clear = async (name: string) => {
    const top = await page.evaluate(() => {
      const barBottom = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect().bottom;
      const shells = document.querySelectorAll('[data-pane-shell][data-pane-visible="1"]');
      const shell = shells[shells.length - 1]!;
      return Math.min(...Array.from(shell.querySelectorAll("*")).map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 4 && r.height > 4).map((r) => r.top - barBottom));
    });
    expect(top, `${name}: nothing of it is behind the bar`).toBeGreaterThanOrEqual(-1);
  };
  try {
    for (const [name, pane, ready] of [
      ["board", { id: "__board__", type: "board" }, '[data-testid="board-toolbar"]'],
      ["terminal", { id: `terminal:${session.id}`, type: "terminal", terminalSessionId: session.id }, ".xterm"],
      ["web page", { id: "browser:e2e-page", type: "browser", title: "Listino", titleSource: "user", url: `${origin}/negozio` }, "[data-browser-page]"],
    ] as [string, SeededPane, string][]) {
      await leave(page);
      await seed(request, [pane]);
      await page.goto("/");
      await expect(page.locator(ready).first()).toBeVisible({ timeout: 20_000 });
      await clear(name);
    }
    await leave(page);
    await resetPaneStore(request, []);
    await seedProjectPane(request, project);
    await page.goto("/");
    await expect(title(page).first()).toBeVisible({ timeout: 20_000 });
    await page.evaluate(({ path, owner }) => window.dispatchEvent(new CustomEvent("open-file", { detail: { path, topicId: owner } })),
      { path: join(project, "prezzi.ts"), owner: `project:${encodeURIComponent(project)}` });
    await expect(page.locator(".cm-editor").first()).toBeVisible({ timeout: 20_000 });
    await clear("file");
  } finally {
    await deleteTerminalSession(request, session.id);
  }
});

for (const dark of [true, false]) {
  test(`CHROME-UNDER-02-${dark ? "dark" : "light"}: the title stays readable over the worst that passes behind it`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-02" });
    for (const pane of [{ id: ids.chat!, type: "chat", topicId: ids.chat! }, { id: "__dashboard__", type: "dashboard" }] as SeededPane[]) {
      // Usage is three answers with the rest folded (USAGE-40): it scrolls past the bar only in a low window.
      await page.setViewportSize({ width: 900, height: pane.type === "chat" ? 700 : 500 });
      await leave(page);
      await seed(request, [pane]);
      await page.goto("/");
      await expect(title(page)).toHaveAttribute("data-pane-id", pane.id, { timeout: 20_000 });
      await expect.poll(async () => (await behindTheBar(page, 300)).scrolled, { timeout: 20_000 }).toBeGreaterThan(100);
      await setTheme(page, dark);
      const sweep = await sweepChromeLabels(page, {
        bar: bar(page), body: page.locator('[data-pane-shell][data-pane-visible="1"]').last(), dark,
        // Both start scrolled and are read back upwards: a page this short has nothing left below.
        wheelStep: 45,
        labels: '[data-testid="cell-title-tab"] [data-testid="pane-tab-label"]',
      });
      console.log(`[TITLE ${pane.type} ${dark ? "dark" : "light"}] worst ${sweep.worst!.ratio.toFixed(2)}:1, spread ${sweep.spread.toFixed(4)}, bar ${sweep.spreadBarra.toFixed(4)}, ${sweep.card}`);
      // The card hides almost all of it from the letters: the bare strip beside
      // it is what says that something really passed.
      expect(Math.max(sweep.spread, sweep.spreadBarra), `${pane.type}: something moves behind the title`).toBeGreaterThan(BACKDROP_SPREAD_FLOOR);
      expect(sweep.worst!.ratio, `${pane.type}: the title keeps AA`).toBeGreaterThanOrEqual(AA_TESTO);
    }
  });
}
