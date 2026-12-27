/**
 * THE PROJECT ROW WITH THE HUB'S DATA (hub-smistamento, HUBBR-16).
 *
 * Six Topics projects, five of which the fake hub knows by their folder's
 * name, as the hub names a project: acme-web (30% of the Claude week, 38% with
 * Codex and Muse, on a 40% budget, three agents at work outside Topics, Opus
 * among them), studio-x (25% of the Claude week on 25%, held by the brake
 * until a day later in the week, priority alta), acme-api (in line, priority
 * bassa), acme-shop (held by the quotas in the hub's short words while one
 * agent still works: the row says the agent, as the hub's row does), acme-docs
 * (idle for three days, its folder gone). The budget is on the Claude
 * share alone, and reached at equality, as the hub's brake reads it.
 * The hub's folder for a row is the last agent's, never the project's: the
 * fixture puts acme-web's in a board worktree, acme-api's in a sibling repo,
 * and misc-a's (held, a cross-project row) right in notes-lab's folder.
 * notes-lab the hub does not know by name, so it shows nothing, misc-a's brake
 * included. The rows carry the dot and the pause on studio-x, the clock on
 * acme-api, nothing on acme-web at rest; on hover acme-web says its share,
 * the number always and the words only whole (never a half word), with the
 * name whole, clear of the command rail, and a long name keeps its letters
 * before the hint keeps its words. The menu says the same in words
 * with what the project is, its share per provider (reachable on the phone,
 * where nothing hovers), its agents with the model mix, the pace of the last
 * hour and the Opus advice, and writes the priority and the budget to the hub's `project-settings`,
 * showing them as read back; a write the hub refuses shows its reason and
 * keeps the old one.
 *
 * The hub is a fake (helpers/fake-hub.ts with `projects`) on the port the test
 * server reads; the real :3360 is never touched, the names are placeholders.
 *
 * Mutation: matching by the hub's folder again (`matchHubProject`,
 * lib/projectHub.ts) puts misc-a's pause on notes-lab and drops acme-web and
 * acme-api, and the first test is red; with the name's button allowed to
 * shrink on hover again (index.css), the name check of the first test is red; with the
 * menu's choice drawn from the click instead of the hub's answer, «a refused
 * write keeps the old priority» is red; with the budget compared on the
 * total again, or with `>` where the hub brakes at `>=` (`overBudget`), the
 * first test is red (the hint's 38%, the missing dot on studio-x); with the
 * brake drawn before the agents again (ProjectHub.tsx `ProjectHubMark`), the
 * acme-shop check of the first test is red; with the restart time printed
 * without its day (`restartParts`), the studio-x tooltip check is red; with
 * the long row renamed on the browser's GET alone, the pushed frame brings the
 * real names back and the short-row case is red.
 *
 * Video on: the recording is the proof. Screenshots of the built surface go to
 * the test's output (`vero-riga-progetto-hub-*.png`, allow-italian: file names the docs expect),
 * taken in the mockups' workspace (helpers/shot-scene.ts): each project open
 * on its chats, and the Dashboard's Consumi beside the rows, as the mockup
 * draws them.
 *
 * @covers HUBBR-16
 */
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, seedProjectInnerChats, seedProjectPane, waitForPaneStoreQuiet } from "./helpers/api-fixtures";
import { seedScene, type Scene } from "./helpers/shot-scene";
import { openProjectUsage } from "./helpers/project-usage-level";
import { longPress } from "./helpers/long-press";
import { canonicalTmpRoot } from "./helpers/file-project";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";
import { recordVideoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 150_000 });

const ROOT = `${canonicalTmpRoot()}/e2e-hubrow-${Date.now().toString(36)}`;
const NAMES = ["acme-web", "studio-x", "acme-api", "acme-shop", "acme-docs", "notes-lab"] as const;
/** The chats each project is open on, as in the mockup's sidebar. */
const CHATS: Record<(typeof NAMES)[number], string[]> = {
  "acme-web": ["Firma della release v1.1", "Revisione checkout"],
  "studio-x": ["Migrazione listino"],
  "acme-api": ["Paginazione degli ordini"],
  "acme-shop": ["Listino"],
  "acme-docs": ["Guida"],
  "notes-lab": ["Note sparse"],
};
const dirOf = (name: string) => `${ROOT}/${name}`;
/** A real icon, as most projects have: the row then carries its glyph slot, and the name has that much less room. */
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#3b82f6"/></svg>';

async function waitForHub(request: APIRequestContext): Promise<void> {
  await expect.poll(async () => {
    const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: { projects?: Array<{ name: string }> } }>;
    return (snap.projects?.data?.projects ?? []).map((p) => p.name).includes("studio-x");
  }, { timeout: 30_000, message: "the live reader never read the fake hub's projects" }).toBe(true);
}

/** A tooltip as written: the app's tooltip layer moves `title` to `data-tip` once it is hovered. */
const tipOf = (l: Locator) => l.evaluate((el) => el.getAttribute("title") ?? el.getAttribute("data-tip"));

/**
 * Whether a name is drawn whole. Not `scrollWidth <= clientWidth`: both are
 * rounded to whole pixels, and a box a fraction of a pixel short of its text
 * passes that check while it draws the ellipsis.
 */
const drawnWhole = (l: Locator) => l.evaluate((el) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  return range.getBoundingClientRect().width <= el.getBoundingClientRect().width + 0.01;
});

/** Whether the hint's words are on its visible line: they wrap below it, out of sight, when they do not fit whole. */
const wordsShown = (week: Locator) => week.evaluate((el) => {
  const words = el.querySelector(".project-hub-hint-words");
  if (!words) return false;
  const box = el.getBoundingClientRect();
  const w = words.getBoundingClientRect();
  return w.top < box.bottom - 0.5 && w.right <= box.right + 0.5;
});

/** The hint never draws a half word: its words are inside it whole, or wholly below its line. */
async function expectWordsWholeOrHidden(week: Locator): Promise<void> {
  const [inside, below] = await week.evaluate((el) => {
    const words = el.querySelector(".project-hub-hint-words")!;
    const box = el.getBoundingClientRect();
    const w = words.getBoundingClientRect();
    return [w.top < box.bottom - 0.5 && w.right <= box.right + 0.5 && w.bottom <= box.bottom + 0.5, w.top >= box.bottom - 0.5];
  });
  expect(inside || below).toBe(true);
}

/** A write through the server's bridge: it reads the hub back and pushes the change to every window. */
async function setBudget(request: APIRequestContext, budgetPct: number): Promise<void> {
  const res = await request.post(`${E2E_BASE}/api/hub/project-settings`, {
    data: { name: "acme-web", budgetPct },
    headers: { "X-Topics-Action-Origin": "interface" }, // the cap is the person's to write
  });
  expect(res.ok()).toBe(true);
}

const projectRow = (page: Page, name: string) => page.locator(".group\\/proj").filter({ has: page.getByTestId(`project-toggle-${name}`) });

/** The Dashboard in the main area, as the mockup shows it beside the rows. */
async function openDashboard(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
    return document.querySelector('[data-testid="dashboard-pane"]') !== null;
  }), { timeout: 20_000 }).toBe(true);
  await expect(page.getByTestId("dashboard-pane").getByTestId("hub-usage-section")).toBeVisible({ timeout: 20_000 });
}

async function openRows(page: Page): Promise<void> {
  await goToApp(page);
  for (const n of NAMES) await expect(page.getByTestId(`project-toggle-${n}`)).toBeVisible({ timeout: 20_000 });
  await expect(projectRow(page, "studio-x").getByTestId("project-hub-mark")).toBeVisible({ timeout: 20_000 });
}

test.describe("project row with the hub", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;

  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, ROOT, NAMES.map((name) => ({ name, chats: CHATS[name] })));
    writeFileSync(`${dirOf("acme-web")}/favicon.svg`, ICON);
    hub = await startFakeHub(undefined, {
      projects: { dirs: { "acme-web": `${ROOT}/.topics/worktrees/acme-web/k3f9`, "acme-api": `${ROOT}/acme-api-brand-kit/studio`, "misc-a": dirOf("notes-lab") } },
    });
    await waitForHub(request);
  });
  test.afterAll(async ({ request }) => {
    await hub?.close();
    await scene?.cleanup(request);
  });
  test.beforeEach(async ({ request }) => {
    await request.post(`${E2E_BASE}/api/hub/e2e-reset`);
  });

  test("the rows: dot and pause on the held project, clock on the one in line, nothing on a project the hub does not know", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await openRows(page);
    await openDashboard(page);

    const studio = projectRow(page, "studio-x").getByTestId("project-hub-mark");
    await expect(studio).toHaveAttribute("data-hold", "held");
    await expect(studio).toHaveAttribute("data-over", "true");
    const pause = studio.locator('[aria-label^="Fermo"]');
    // The budget brake, said once: the numbers are the dot's, the project's own name is not repeated.
    // The budget waits on the weekly reset, days away: the restart says its day, never a bare time of a later day.
    await expect.poll(() => tipOf(pause)).toMatch(/^Fermo per il budget · riparte \S+ alle \d\d:\d\d$/);
    await expect(studio.getByTestId("project-hub-priority-mark")).toHaveAttribute("data-priority", "alta");
    await expect.poll(() => tipOf(studio.getByTestId("project-hub-priority-mark"))).toBe("Priorità alta");
    await expect.poll(() => tipOf(studio.locator('[aria-label="Oltre il budget della settimana"]'))).toBe("Oltre il budget della settimana: 25% della settimana Claude su 25% di budget");

    const api = projectRow(page, "acme-api").getByTestId("project-hub-mark");
    await expect(api).toHaveAttribute("data-hold", "queued");
    await expect(api).not.toHaveAttribute("data-over", "true");
    await expect.poll(() => tipOf(api.locator('[aria-label^="In coda"]'))).toBe("In coda: 2 lavori in attesa di partire");
    await expect(api.getByTestId("project-hub-priority-mark")).toHaveAttribute("data-priority", "bassa");

    // acme-shop is held, but an agent still works there: the row says the agent, not the pause.
    const shop = projectRow(page, "acme-shop").getByTestId("project-hub-mark");
    await expect(shop).toHaveAttribute("data-working", "1");
    await expect(shop).not.toHaveAttribute("data-hold", /.*/);
    await expect(shop.getByTestId("project-hub-working")).toHaveText("1");
    await expect(shop.locator('[aria-label^="Fermo"]')).toHaveCount(0);

    // acme-web is inside its budget: no dot and no pause, its three agents at work outside Topics.
    const webMark = projectRow(page, "acme-web").getByTestId("project-hub-mark");
    await expect(webMark).toHaveAttribute("data-working", "3");
    await expect(webMark).not.toHaveAttribute("data-over", "true");
    await expect(webMark.getByTestId("project-hub-working")).toHaveText("3");
    await expect.poll(() => tipOf(webMark.getByTestId("project-hub-working"))).toBe("3 agenti al lavoro");
    // acme-docs nobody works on: nothing at rest.
    await expect(projectRow(page, "acme-docs").getByTestId("project-hub-mark")).toHaveCount(0);
    const week = projectRow(page, "acme-web").getByTestId("project-hub-week");
    await expect(week).toBeHidden();
    // notes-lab is not the hub's: nothing of the hub at all.
    await expect(projectRow(page, "notes-lab").getByTestId("project-hub-mark")).toHaveCount(0);
    await expect(projectRow(page, "notes-lab").getByTestId("project-hub-week")).toHaveCount(0);

    await projectRow(page, "acme-web").hover();
    await expect(week).toBeVisible();
    // The Claude share (the budget's figure), never the 38% of all providers; the words whole or not at all.
    await expect(week.locator("> span").first()).toHaveText("30%");
    await expect(week.locator(".project-hub-hint-words")).toHaveText("\u00a0della settimana Claude");
    await expectWordsWholeOrHidden(week);
    // The name stays whole beside the hint, its icon included.
    await expect(projectRow(page, "acme-web").locator('[data-row-glyph-slot="favicon"] img, [data-row-glyph-slot="favicon"] svg').first()).toBeVisible({ timeout: 20_000 });
    const name = projectRow(page, "acme-web").locator('[data-row-name="project"]');
    const nameWhole = () => drawnWhole(name);
    await expect.poll(nameWhole).toBe(true);
    await expect.poll(() => tipOf(week)).toBe("30% della settimana Claude su 40% di budget\n3 agenti al lavoro");
    // Clear of the command rail that shows on hover, and inside the row.
    const rail = projectRow(page, "acme-web").locator("> .row-actions");
    const [w, r, rowBox] = await Promise.all([week.boundingBox(), rail.boundingBox(), projectRow(page, "acme-web").boundingBox()]);
    expect(w!.x + w!.width).toBeLessThanOrEqual(r!.x);
    expect(w!.x).toBeGreaterThan(rowBox!.x);
    // The picture is taken on a settled row: the project glyph slot can still land while the page settles.
    await expect.poll(nameWhole).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-scuro.png") });
    expect(await nameWhole()).toBe(true);
    // The agents' mark gives way only when the row runs short: on a row with
    // room (a closed project, one command in the rail) it stays beside the share.
    await projectRow(page, "acme-shop").hover();
    await expect(projectRow(page, "acme-shop").getByTestId("project-hub-week")).toBeVisible();
    await expect(shop.getByTestId("project-hub-working")).toBeVisible();
    const [shopMark, shopWorking] = await Promise.all([shop.boundingBox(), shop.getByTestId("project-hub-working").boundingBox()]);
    expect(shopWorking!.x + shopWorking!.width, "the agents' mark is drawn whole").toBeLessThanOrEqual(shopMark!.x + shopMark!.width + 0.5);
    expect(shopWorking!.y, "the agents' mark is on the visible line").toBeLessThan(shopMark!.y + shopMark!.height);
  });

  test("the menu: the facts in words, the priority written and read back, the budget too", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await openRows(page);
    await openDashboard(page);

    await page.getByTestId("project-toggle-studio-x").click({ button: "right" });
    await openProjectUsage(page);
    const studioMenu = page.getByTestId("project-hub-menu");
    await expect(studioMenu).toHaveAttribute("data-project-hub", "studio-x");
    await expect(studioMenu.getByTestId("project-hub-menu-week")).toHaveText("25% della settimana Claude su 25% di budget");
    await expect(studioMenu.getByTestId("project-hub-menu-hold")).toHaveText(/^Fermo per il budget · riparte \S+ alle \d\d:\d\d$/);
    await page.keyboard.press("Escape");
    await expect(studioMenu).toHaveCount(0);

    // Opened from the row's bottom edge, so the menu falls below the row and the picture shows the name too.
    const toggle = page.getByTestId("project-toggle-acme-web");
    const tBox = (await toggle.boundingBox())!;
    await toggle.click({ button: "right", position: { x: 8, y: tBox.height - 1 } });
    await openProjectUsage(page);
    const menu = page.getByTestId("project-hub-menu");
    await expect(menu).toHaveAttribute("data-project-hub", "acme-web");
    await expect(menu.getByTestId("project-hub-menu-week")).toHaveText("30% della settimana Claude su 40% di budget");
    await expect(menu.getByTestId("project-hub-menu-hold")).toHaveCount(0);
    await expect(menu.getByTestId("project-hub-priority-normale")).toHaveAttribute("aria-checked", "true");
    // The budget in force (40) is not a step: it is offered beside them.
    await expect(menu.getByTestId("project-hub-budget-40")).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-chiaro.png") });

    await menu.getByTestId("project-hub-priority-alta").click();
    await expect.poll(() => hub!.posts.filter((p) => p.path === "project-settings")).toEqual([{ path: "project-settings", name: "acme-web", priority: "alta" }]);
    await expect(menu.getByTestId("project-hub-priority-alta")).toHaveAttribute("aria-checked", "true");
    expect(hub!.priorities["acme-web"]).toBe("alta");

    // The tray's steps: 5 to 30, and the one in force beside them.
    for (const v of ["none", "5", "10", "15", "20", "30", "40"]) await expect(menu.getByTestId(`project-hub-budget-${v}`)).toBeVisible();
    await expect(menu.getByTestId("project-hub-budget-hint")).toHaveText(/^In % della settimana Claude\. Oltre, niente nuovi sottoagenti né lavori in background: chat, card e automazioni continuano\./);
    await menu.getByTestId("project-hub-budget-30").click();
    await expect(menu.getByTestId("project-hub-menu-week")).toHaveText("30% della settimana Claude su 30% di budget");
    await expect(menu.getByTestId("project-hub-budget-30")).toHaveAttribute("aria-checked", "true");
    expect(hub!.budgets["acme-web"]).toBe(30);
    // The priority written before is untouched by the budget's write.
    expect(hub!.priorities["acme-web"]).toBe("alta");
    await expect(menu.getByTestId("project-hub-priority-alta")).toHaveAttribute("aria-checked", "true");
  });

  test("the menu's facts: what the project is, the share per provider, the agents, the Opus advice, idle since when", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await openRows(page);

    await page.getByTestId("project-toggle-acme-web").click({ button: "right" });
    await openProjectUsage(page);
    const menu = page.getByTestId("project-hub-menu");
    await expect(menu).toHaveAttribute("data-project-hub", "acme-web");
    // Every provider that spent, each on its own bar: the split the hub's columns gave, without a hover.
    await expect(menu.getByTestId("project-hub-share-claude")).toContainText("30%");
    await expect(menu.getByTestId("project-hub-share-codex")).toContainText("2%");
    await expect(menu.getByTestId("project-hub-share-muse")).toContainText("6%");
    const toggle = menu.getByTestId("project-hub-agents-toggle");
    await expect(toggle).toContainText("3 agenti al lavoro");
    await expect(menu.getByTestId("project-hub-agents-mix")).toHaveText("1 Opus · 1 Sonnet · 1 gpt-5");
    // The last hour of all its agents: 400 k + 90 k.
    await expect(menu.getByTestId("project-hub-agents-pace")).toHaveText("490 k/h");
    await expect(menu.getByTestId("project-hub-opus")).toHaveText("1 Opus da 2 h su un progetto al 30% della settimana Claude: valuta Sonnet");
    await expect(menu.getByTestId("project-hub-agent")).toHaveCount(0);
    await toggle.click();
    const agents = menu.getByTestId("project-hub-agent");
    await expect(agents).toHaveCount(3);
    // The hub's readable title, never its raw one; the session's tokens and share of the week.
    await expect(agents.nth(0)).toContainText("Revisione del checkout");
    await expect(agents.nth(0)).not.toContainText("[claude]");
    await expect(agents.nth(0).getByTestId("project-hub-agent-meta")).toHaveText(/^sessione · da 2 h · \d min fa · 1,2 M token · 1,5% sett\.$/);
    await expect.poll(() => tipOf(agents.nth(0).getByTestId("project-hub-agent-open"))).toBe("Si apre in Claude Code desktop");
    // The sub-agent one step in, and no way in where the hub knows none.
    await expect(agents.nth(1)).toHaveAttribute("data-depth", "1");
    await expect(agents.nth(2).getByTestId("project-hub-agent-open")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-agenti-scuro.png") });
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await page.getByTestId("project-toggle-acme-shop").click({ button: "right" });
    await openProjectUsage(page);
    await expect(menu.getByTestId("project-hub-agents-toggle")).toContainText("1 agente al lavoro");
    // The hub's short words, the time it appended replaced by the menu's own.
    await expect(menu.getByTestId("project-hub-menu-hold")).toHaveText(/^Fermo: Muse sopra ritmo · Codex esaurito · riparte (\S+ )?alle \d\d:\d\d$/);
    await page.keyboard.press("Escape");

    await page.getByTestId("project-toggle-acme-docs").click({ button: "right" });
    await openProjectUsage(page);
    await expect(menu.getByTestId("project-hub-menu-what")).toHaveText("Documentazione di Acme");
    await expect(menu.getByTestId("project-hub-menu-idle")).toHaveText(/^Fuori da Topics nessun agente da 3 g, l'ultimo il \d+ \S+ \(Codex\)$/);
    await expect(menu.getByTestId("project-hub-menu-gone")).toHaveText("La cartella era temporanea e non esiste più");
    await expect(menu.getByTestId("project-hub-agents")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-fermo-scuro.png") });
  });

  test("a refused write keeps the old priority and says why", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openRows(page);
    hub!.refuseSettings = "file dei budget non scrivibile";
    await page.getByTestId("project-toggle-acme-web").click({ button: "right" });
    await openProjectUsage(page);
    const menu = page.getByTestId("project-hub-menu");
    await menu.getByTestId("project-hub-priority-bassa").click();
    await expect(menu.getByTestId("project-hub-menu-error")).toHaveText("Non salvato: file dei budget non scrivibile");
    await expect(menu.getByTestId("project-hub-priority-normale")).toHaveAttribute("aria-checked", "true");
    await expect(menu.getByTestId("project-hub-priority-bassa")).toHaveAttribute("aria-checked", "false");
  });

  test("phone, 390 px: the signals on the rows, the menu from a long press", async ({ browser, browserName }, testInfo) => {
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "it-IT",
      ...recordVideoIfAllowed({ dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } }),
    });
    const page = await ctx.newPage();
    try {
      await page.goto("/");
      await expect(page.getByTestId("mobile-chrome-bar")).toBeVisible({ timeout: 30_000 });
      await expect(projectRow(page, "studio-x").getByTestId("project-hub-mark")).toBeVisible({ timeout: 20_000 });
      await expect(projectRow(page, "acme-api").getByTestId("project-hub-mark")).toHaveAttribute("data-hold", "queued");
      // No hover on a finger: the share is in the menu, never a hint left on the row.
      await expect(projectRow(page, "acme-web").getByTestId("project-hub-week")).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-telefono.png") });
      const menu = page.getByTestId("project-hub-menu");
      // The finger stays down until the menu is there; WebKit has no `Touch`
      // constructor, so there the hold is the `contextmenu` the app
      // synthesises (`openContextMenuAt`), at the finger's point.
      if (browserName === "webkit") {
        await page.getByTestId("project-toggle-studio-x").evaluate((el) => {
          const r = el.getBoundingClientRect();
          el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
        });
      } else await longPress(page, '[data-testid="project-toggle-studio-x"]', { until: page.getByTestId("project-usage") });
      await openProjectUsage(page);
      await expect(menu.getByTestId("project-hub-menu-week")).toHaveText("25% della settimana Claude su 25% di budget");
      // The split per provider is in the menu, where a finger reaches it.
      await expect(menu.getByTestId("project-hub-share-claude")).toContainText("25%");
      await expect(menu.getByTestId("project-hub-share-muse")).toContainText("2%");
      await expect(menu.getByTestId("project-hub-priority")).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-telefono-menu.png") });
    } finally {
      await ctx.close();
    }
  });

  test("a short row hides the agents' mark whole, never a sliver of it", async ({ page, request }, testInfo) => {
    // A long name with the hub's agents: the fake hub knows acme-web (three
    // agents), renamed at the fake hub so the long row carries the same signals.
    // The row is too short for the mark beside the share (name > arrow > share
    // > signals), and a lone mark used to stay on the visible line, clipped to
    // 1.3px: a stray dot left of «30%». Without the `::before` rule of
    // `.project-hub-signals` (index.css) the sliver is back and this is red.
    const LONG = "gestionale-amministrazione-condomini";
    const dir = `${ROOT}/${LONG}`;
    mkdirSync(dir, { recursive: true });
    const id = (await createTopic(request, `Chat ${LONG}`, { projectPath: dir })).id;
    try {
      // The long row borrows acme-web's hub data, renamed at the source: a
      // rename of the browser's GET alone is undone by the next pushed frame,
      // which carries the real names and leaves the row with no signals.
      hub!.rename = { from: "acme-web", to: LONG };
      await setBudget(request, 40);
      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      const row = projectRow(page, LONG);
      const mark = row.getByTestId("project-hub-mark");
      await expect(mark.getByTestId("project-hub-working")).toHaveText("3", { timeout: 20_000 });
      // Force the pushed frame a slow runner gets from the timer: a new
      // budget changes the reading and leaves the row's geometry as it was.
      await setBudget(request, 50);
      await expect.poll(() => tipOf(row.getByTestId("project-hub-week"))).toContain("su 50% di budget");
      await row.hover();
      await expect(row.getByTestId("project-hub-week")).toBeVisible();
      await expect(row.getByTestId("project-hub-week").locator("> span").first()).toHaveText("30%");
      // What of the mark is painted: its box cut by the clip of the signals.
      const painted = () => mark.evaluate((clip) => {
        const c = clip.getBoundingClientRect();
        const w = clip.querySelector('[data-testid="project-hub-working"]')!.getBoundingClientRect();
        const width = Math.max(0, Math.min(c.right, w.right) - Math.max(c.left, w.left));
        const height = Math.max(0, Math.min(c.bottom, w.bottom) - Math.max(c.top, w.top));
        return { drawn: w.width > 0 && w.height > 0, area: Math.round(width * height * 100) / 100 };
      });
      await expect.poll(painted).toEqual({ drawn: true, area: 0 });
      await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-corta.png") });
    } finally {
      hub!.rename = null;
      await setBudget(request, 40).catch(() => {});
      await deleteTopic(request, id).catch(() => {});
    }
  });

  test("a long name keeps its letters before the hint keeps its words", async ({ page, request }, testInfo) => {
    const long = `${ROOT}/acme-brand-guidelines`;
    mkdirSync(long, { recursive: true });
    writeFileSync(`${long}/favicon.svg`, ICON);
    const id = (await createTopic(request, "Chat acme-brand-guidelines", { projectPath: long })).id;
    // The chat open inside its project, so the row keeps a child for the whole
    // test. With only the top-level tab the child leaves once the app settles,
    // the row drops to no activity, trades places with the project the case
    // above left open and slides from under the pointer.
    await seedProjectPane(request, long);
    await seedProjectInnerChats(request, long, [id]);
    await waitForPaneStoreQuiet(request);
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.emulateMedia({ colorScheme: "dark" });
      await openRows(page);
      const row = projectRow(page, "acme-brand-guidelines");
      await expect(page.getByTestId("project-toggle-acme-brand-guidelines")).toBeVisible({ timeout: 20_000 });
      // Its chat under it: the row has its final place in the list.
      await expect(page.getByRole("treeitem", { name: /Chat acme-brand-guidelines/ })).toBeVisible({ timeout: 20_000 });
      // The favicon lands after the row and re-renders it; WebKit only gives
      // :hover back to a re-rendered row on the next pointer move, so a hover
      // taken before that could be gone by the measure (week and rail without
      // a box, CI run 48952822050). Hover the settled row.
      await expect(row.locator('[data-row-glyph-slot="favicon"] img, [data-row-glyph-slot="favicon"] svg').first()).toBeVisible({ timeout: 20_000 });
      await row.hover();
      const week = row.getByTestId("project-hub-week");
      await expect(week).toBeVisible();
      await expect(week).toContainText("4%");
      // Either the name is whole, or the hint's words already gave all their room.
      const nameClipped = !(await drawnWhole(row.locator('[data-row-name="project"]')));
      if (nameClipped) expect(await wordsShown(week)).toBe(false);
      await expectWordsWholeOrHidden(week);
      const rail = row.locator("> .row-actions");
      const [w, r] = await Promise.all([week.boundingBox(), rail.boundingBox()]);
      expect(w!.x + w!.width).toBeLessThanOrEqual(r!.x);
      await page.screenshot({ path: testInfo.outputPath("vero-riga-progetto-hub-nome-lungo.png") });
    } finally {
      await deleteTopic(request, id).catch(() => {});
    }
  });
});
