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
import { behindTheBar } from "./helpers/behind-bar";
import { AA_TESTO } from "./helpers/contrast";
import { sweepChromeLabels, setTheme, ONE_LEVEL } from "./helpers/chrome-contrast";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { longChat } from "./helpers/long-chat";
import { E2E_BASE } from "./helpers/test-server";
import { quotaUseAnswer } from "./helpers/quota-use-answer";
import { hermetic } from "./fixtures/hermetic";
import { bringTabForward } from "./helpers/tab-front";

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
  return { gap: (extras ?? slot).left - words.right, after: extras ? slot.left - extras.right : null, tail: own.right - slot.right, width: own.width, cut: slot.right > own.right + 0.5, over: el.matches(":hover") };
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
      // Away and over again until the two agree: a page that ends its load between them widens the
      // tab by its icon, and that is not the pointer. A width the pointer changes never agrees.
      await expect(async () => {
        await page.mouse.move(width - 4, 890);
        const away = await spacing(title(page));
        await title(page).hover();
        await expect(title(page).getByTestId("pane-tab-close")).toBeVisible({ timeout: 1_000 });
        const hovered = await spacing(title(page));
        expect([away.over, hovered.over], `${name} at ${width}: measured away from the pointer, then under it`).toEqual([false, true]);
        expect(hovered.width, `${name} at ${width}: the pointer changes no width`).toBeCloseTo(away.width, 1);
      }).toPass({ timeout: 12_000 });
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
  test("BROWSER-TAB-ADDRESS-01b: in the strip the active tab says both, the others their name", async ({ page, request, browserName }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-TAB-ADDRESS-01" });
    // An id for each engine: the server remembers the last address of a page, and the port of this site changes at every run.
    const front = { id: `browser:e2e-front-${browserName}`, type: "browser", title: "Listino", titleSource: "user", url: `${origin}/negozio/listino` };
    const other = { id: `browser:e2e-other-${browserName}`, type: "browser", title: "Ordini", titleSource: "user", url: `${origin}/negozio/ordini` };
    const third = { ...other, id: `browser:e2e-third-${browserName}`, title: "Resi", url: `${origin}/negozio/resi` };
    await leave(page);
    await seed(request, [front, other, third]);
    await page.goto("/");
    const tab = (id: string) => page.locator(`[role="tab"][data-pane-id="${id}"]`);
    await bringTabForward(tab(front.id));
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
  const fresh = page.getByTestId("title-page-commands").getByTestId("hub-usage-live");
  for (const width of [1440, 900]) {
    await page.setViewportSize({ width, height: 700 });
    await page.goto("/");
    await expect(fresh).toBeVisible({ timeout: 20_000 });
    const [name, live, row] = await Promise.all([title(page), fresh, page.getByTestId("cell-title-row")].map((l) => l.boundingBox()));
    const middle = (b: typeof name) => b!.y + b!.height / 2;
    expect(Math.abs(middle(name) - middle(live)), `${width}: one row`).toBeLessThan(2);
    expect(live!.x, `${width}: after the name`).toBeGreaterThan(name!.x + name!.width);
    expect(live!.x + live!.width, `${width}: inside the row`).toBeLessThanOrEqual(row!.x + row!.width);
    // Its name is on the title alone: in the page it is for who listens to it.
    const names = await page.locator('[data-testid="dashboard-pane"] h1').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    expect(names.every((w) => w <= 1), `${width}: the name is not written again`).toBe(true);
    await behindTheBar(page, 160);
    const stuck = await page.locator('[data-testid="dashboard-pane"] *').evaluateAll((els) => els.filter((el) => /sticky|fixed/.test(getComputedStyle(el).position)).length);
    expect(stuck, `${width}: no second bar`).toBe(0);
  }
  // On a phone too, on the title's bar: once, and never a row of the page.
  await page.setViewportSize({ width: 375, height: 700 });
  await expect(fresh).toBeVisible();
  await expect(page.getByTestId("hub-usage-live")).toHaveCount(1);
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

test("CHROME-UNDER-01c: a web page, and a terminal's grid, stay whole below the bar", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-01" });
  const session = await createTerminalSession(request, { cwd: "/tmp", name: "Prova" });
  const clear = async (name: string) => {
    const top = await page.evaluate(() => {
      const barBottom = document.querySelector(".pane-chrome-bar")!.getBoundingClientRect().bottom;
      const shells = document.querySelectorAll('[data-pane-shell][data-pane-visible="1"]');
      const shell = shells[shells.length - 1]!;
      return Math.min(...Array.from(shell.querySelectorAll('*:not([data-testid="terminal-history"])')).map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 4 && r.height > 4).map((r) => r.top - barBottom));
    });
    expect(top, `${name}: nothing of it is behind the bar`).toBeGreaterThanOrEqual(-1);
  };
  try {
    for (const [name, pane, ready] of [
      ["terminal", { id: `terminal:${session.id}`, type: "terminal", terminalSessionId: session.id }, ".xterm"],
      ["web page", { id: "browser:e2e-page", type: "browser", title: "Listino", titleSource: "user", url: `${origin}/negozio` }, "[data-browser-page]"],
    ] as [string, SeededPane, string][]) {
      await leave(page);
      await seed(request, [pane]);
      await page.goto("/");
      await expect(page.locator(ready).first()).toBeVisible({ timeout: 20_000 });
      await clear(name);
    }
  } finally {
    await deleteTerminalSession(request, session.id);
  }
});

/**
 * The bar on its own pixels, with dark blocks and long lines going by: the same picture wherever the page is, and the
 * same as at rest, so there is no edge between the bar and the page either. Over a coloured desktop for the Mac's window.
 */
for (const width of [1440, 834]) for (const dark of [false, true]) {
  test(`CHROME-UNDER-02d-${width}-${dark ? "dark" : "light"}: nothing of what scrolls is read through the bar, and no line parts it from the page`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-02" });
    await page.setViewportSize({ width, height: 700 });
    await leave(page);
    await seed(request, [{ id: ids.chat!, type: "chat", topicId: ids.chat! }]);
    await page.goto("/");
    await expect(title(page)).toHaveAttribute("data-pane-id", ids.chat!, { timeout: 20_000 });
    await expect.poll(async () => (await behindTheBar(page, 300)).scrolled, { timeout: 20_000 }).toBeGreaterThan(100);
    await setTheme(page, dark);
    await page.mouse.move(4, 690);
    // From the end of the title, half way to the commands: the letters there are the bar's own business.
    const box = (await bar(page).boundingBox())!;
    const name = (await title(page).boundingBox())!;
    const x = Math.ceil(name.x + name.width) + 4;
    const clip = { x, y: box.y, width: Math.floor((box.x + box.width - x) / 2), height: box.height };
    expect(clip.width, "bare bar to look at").toBeGreaterThan(80);
    const shot = async (top: number) => {
      const at = await behindTheBar(page, top);
      return { behind: at.behind.length, png: (await page.screenshot({ clip, animations: "disabled" })).toString("base64") };
    };
    /** The widest step of any channel between two pictures. */
    const apart = (a: string, b: string) => page.evaluate(async (shots) => {
      const [p, q] = await Promise.all(shots.map(async (png) => {
        const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const ctx = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height }).getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, img.width, img.height).data;
      }));
      let most = 0;
      for (let i = 0; i < p!.length; i++) most = Math.max(most, Math.abs(p![i]! - q![i]!));
      return most;
    }, [a, b]);
    for (const frost of [false, true]) {
      await page.evaluate((on) => {
        document.documentElement.classList.toggle("native-frost", on);
        document.documentElement.style.background = on ? "linear-gradient(120deg, #1d2b53, #b0567a 50%, #2f7d6b)" : "";
        document.body.style.background = on ? "transparent" : "";
      }, frost);
      const first = await shot(120);
      let passed = first.behind;
      for (const top of [150, 185, 230, 290, 340]) {
        const next = await shot(top);
        passed += next.behind;
        expect(await apart(first.png, next.png), `${frost ? "the Mac's window" : "a browser"}: levels of 255 that change on the bar at ${top}`).toBeLessThanOrEqual(1);
      }
      // The same places in the text: a browser has lines behind the bar there, the Mac's window draws none.
      if (frost) expect(passed, "lines drawn behind the bar").toBe(0);
      else expect(passed, "lines behind the bar on the way").toBeGreaterThan(0);
      expect(await apart(first.png, (await shot(0)).png), `${frost ? "the Mac's window" : "a browser"}: the bar has the colour of the page at rest`).toBeLessThanOrEqual(1);
    }
  });
}

for (const dark of [true, false]) {
  test(`CHROME-UNDER-02-${dark ? "dark" : "light"}: the title stays readable over the worst that passes behind it`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHROME-UNDER-02" });
    // Names and numbers in the usage page, or it is empty where its title stands.
    await page.route("**/api/usage/quota?*", (route) => route.fulfill({ json: quotaUseAnswer(7) }));
    for (const pane of [{ id: ids.chat!, type: "chat", topicId: ids.chat! }, { id: "__dashboard__", type: "dashboard" }] as SeededPane[]) {
      // Usage is three answers with the rest folded (USAGE-40): it scrolls past the bar only in a low window.
      await page.setViewportSize({ width: 900, height: pane.type === "chat" ? 700 : 500 });
      await leave(page);
      await seed(request, [pane]);
      await page.goto("/");
      await expect(title(page)).toHaveAttribute("data-pane-id", pane.id, { timeout: 20_000 });
      await expect.poll(async () => { const at = await behindTheBar(page, 300); return at.scrolled > 100 && at.behind.length > 0; }, { timeout: 20_000, message: "a line of text is behind the bar" }).toBe(true);
      await setTheme(page, dark);
      const sweep = await sweepChromeLabels(page, {
        bar: bar(page), body: page.locator('[data-pane-shell][data-pane-visible="1"]').last(), dark,
        // Both start scrolled and are read back upwards: a page this short has nothing left below.
        wheelStep: 45,
        labels: '[data-testid="cell-title-tab"] [data-testid="pane-tab-label"]',
      });
      console.log(`[TITLE ${pane.type} ${dark ? "dark" : "light"}] worst ${sweep.worst!.ratio.toFixed(2)}:1, spread ${sweep.spread.toFixed(4)}, bar ${sweep.spreadBarra.toFixed(4)}, ${sweep.card}`);
      // The ground is whole: what passes is behind it, and not a pixel of it comes through, under the letters or beside them.
      expect(sweep.moving, `${pane.type}: something is read through the bar`).toBeLessThan(ONE_LEVEL);
      expect(sweep.worst!.ratio, `${pane.type}: the title keeps AA`).toBeGreaterThanOrEqual(AA_TESTO);
    }
  });
}
