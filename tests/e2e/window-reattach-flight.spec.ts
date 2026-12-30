/**
 * "Riporta" from a torn-off window: where the tab goes, whether it is in front, in
 * how long, and the flight that shows it. Two pages on one server, the shell faked;
 * what the fake relays, the real one relays the same way.
 *
 * @covers WINDOW-07
 * @covers WINDOW-09
 * @covers WINDOW-10
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic, resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { waitForLayoutSettled } from "./helpers/layout";
import { calls, openAsked, openWindow, rowOf, shot, tabOf } from "./helpers/two-windows";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 }, contextOptions: { reducedMotion: "no-preference" } });
test.describe.configure({ timeout: 90_000 });

const ROOT = canonicalTmpDir("e2e-reattach-flight");
const PROJECT = join(ROOT, "sito-demo");
const LOOSE = "Menu: larghezze uguali";
const OTHER = "Icone del menu";
const IN_PROJECT = "Rifinire la landing";
const BROWSER_TAB = "browser:anteprima";

const KINDS = ["loose chat", "project chat", "project", "terminal", "browser"] as const;
type Kind = (typeof KINDS)[number];

let looseId = "";
let otherId = "";
let chatId = "";
let sessionId = "";
let projectPaneId = "";

test.beforeEach(async ({ request }) => {
  mkdirSync(PROJECT, { recursive: true });
  looseId = (await createTopic(request, LOOSE)).id;
  otherId = (await createTopic(request, OTHER)).id;
  chatId = (await createTopic(request, IN_PROJECT, { projectPath: PROJECT })).id;
  sessionId = (await createTerminalSession(request, { cwd: PROJECT, name: "dev:client" })).id;
  await resetPaneStore(request, [looseId, otherId]);
  await seedProjectInnerPanes(request, PROJECT, [
    { id: `terminal:${sessionId}`, type: "terminal", title: "dev:client" },
    { id: BROWSER_TAB, type: "browser", title: "Anteprima", url: "http://127.0.0.1:9/", titleSource: "user" },
  ], [chatId]);
  projectPaneId = await seedProjectPane(request, PROJECT);
});
test.afterEach(async ({ request }) => {
  await deleteTerminalSession(request, sessionId);
  for (const id of [looseId, otherId, chatId]) await deleteTopic(request, id);
});
test.afterAll(() => removeTmpDir(ROOT));

const FLIGHT = 7;
type Shell = Window & { __calls: { cmd: string; args: Record<string, unknown> }[]; __relay?: (args: unknown) => void; __front?: number; __places?: string[]; __grey?: boolean; __welcome?: boolean };

/** The tab's id in the window it comes back to: inside its project it can have another one. */
const homeIds = (kind: Kind) => ({
  "loose chat": looseId, "project chat": `chat:${chatId}`, project: projectPaneId, terminal: `terminal:${sessionId}`, browser: BROWSER_TAB,
}[kind]);
const tornId = (kind: Kind) => (kind === "project chat" ? chatId : homeIds(kind));

const INSIDE: readonly Kind[] = ["project chat", "terminal", "browser"];

/** `loaded`: the project has been on the screen since the page opened. */
async function openMain(context: BrowserContext, loaded = false): Promise<Page> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await expect(rowOf(main, LOOSE)).toBeVisible({ timeout: 15_000 });
  await main.getByTestId("project-toggle-sito-demo").click();
  await expect(rowOf(main, IN_PROJECT)).toBeVisible({ timeout: 15_000 });
  if (loaded) {
    await rowOf(main, IN_PROJECT).click();
    for (const id of [`chat:${chatId}`, `terminal:${sessionId}`, BROWSER_TAB]) await expect(tabOf(main, id).first()).toBeVisible({ timeout: 15_000 });
  }
  return main;
}

/** Tears `ids` off into one window, which passes its requests on at once, as the shell does. */
async function tear(context: BrowserContext, main: Page, ids: string[]): Promise<Page> {
  await main.evaluate((paneIds) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds }, cancelable: true })), ids);
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, ids[0]).first()).toBeAttached({ timeout: 15_000 });
  await torn.exposeFunction("__relay", (args: { pane: string; adopt: boolean; data: unknown; flight?: unknown }) =>
    main.evaluate(({ a, flight }) => window.dispatchEvent(new CustomEvent("topics:show-pane", {
      detail: { paneId: a.pane, adopt: a.adopt, pane: a.data, ...(a.flight ? { flight } : {}) },
    })), { a: args, flight: FLIGHT }));
  await torn.evaluate(() => {
    const w = window as unknown as Shell;
    const kept = w.__calls;
    const push = kept.push.bind(kept);
    kept.push = (...all) => { for (const c of all) if (c.cmd === "window_show_pane") w.__relay!(c.args); return push(...all); };
  });
  return torn;
}

/** Notes when the tab is drawn in front here, by the clock both pages share. */
const watchFront = (main: Page, id: string) => main.evaluate((paneId) => {
  const look = () => {
    const tab = [...document.querySelectorAll<HTMLElement>(`[data-pane-id="${CSS.escape(paneId)}"]`)].find((el) => el.dataset.active === "true" && el.getBoundingClientRect().width > 0);
    if (!tab) { requestAnimationFrame(look); return; }
    const w = window as unknown as Shell;
    const start = (w.__front = Date.now());
    const places: string[] = (w.__places = []);
    let last = "";
    const follow = () => {
      const el = [...document.querySelectorAll<HTMLElement>(`[data-pane-id="${CSS.escape(paneId)}"][data-active="true"]`)].find((t) => t.getBoundingClientRect().width > 0);
      const r = el?.getBoundingClientRect();
      const said = el && r ? `x ${Math.round(r.x)} w ${Math.round(r.width)}${getComputedStyle(el).opacity === "0" ? " unseen" : ""}` : "gone";
      if (said !== last) places.push(`${Date.now() - start}ms ${said}`);
      last = said;
      if (Date.now() - start < 1_500) requestAnimationFrame(follow);
    };
    follow();
  };
  look();
}, id);

const greyRows = '[data-testid="chat-skeleton"]';
/** What the real app was filmed doing wrong: a picture coming down on the grey rows
 *  of an opening chat, and the emptied window greeting the person under it. */
async function watchForFlashes(main: Page, torn: Page) {
  await main.evaluate((grey) => {
    const w = window as unknown as Shell;
    const push = w.__calls.push.bind(w.__calls);
    w.__calls.push = (...all) => {
      if (w.__grey === undefined && all.some((c) => c.cmd === "window_fly_home")) w.__grey = [...document.querySelectorAll(grey)].some((e) => e.getBoundingClientRect().width > 0);
      return push(...all);
    };
  }, greyRows);
  await torn.evaluate(() => {
    const w = window as unknown as Shell;
    const look = () => { if (document.querySelector('[data-testid="grid-welcome"]')) w.__welcome = true; };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true });
  });
}

/** Presses "Riporta" and says after how many ms the tab was in front in the main window. */
async function bringBack(main: Page, torn: Page, id: string): Promise<number> {
  await waitForLayoutSettled(torn);
  await watchFront(main, id);
  await torn.evaluate(() => {
    document.querySelector('[data-testid="window-reattach"]')!.addEventListener("click", () => { (window as unknown as Shell).__front = Date.now(); }, { capture: true, once: true });
  });
  await torn.getByTestId("window-reattach").click({ timeout: 5_000 });
  await expect.poll(() => main.evaluate(() => (window as unknown as Shell).__front ?? 0), { timeout: 15_000 }).toBeGreaterThan(0);
  const pressed = await torn.evaluate(() => (window as unknown as Shell).__front!);
  return (await main.evaluate(() => (window as unknown as Shell).__front!)) - pressed;
}

const report = (what: string, ms: number) => {
  console.log(`[reattach] ${what}: in front after ${ms} ms`);
  test.info().annotations.push({ type: "reattach-ms", description: `${what}: ${ms}` });
};

const flights = (main: Page) => calls(main, "window_fly_home") as Promise<{ flight: number; to: Record<"x" | "y" | "w" | "h" | "view", number>; motion: { duration: number; curve: number[] } }[]>;

/** One flight, that ends on the tab as it is once everything has settled. A tab can
 *  still grow to its name meanwhile: its place is what must be right. */
async function expectLanding(main: Page, id: string, slack = 2) {
  await expect.poll(async () => (await flights(main)).length).toBeGreaterThan(0);
  // Its neighbours can still be on their way: the place is the one that stays.
  await waitForLayoutSettled(main);
  await expect.poll(async () => {
    const { to } = (await flights(main)).at(-1)!;
    const at = (await tabOf(main, id).first().boundingBox())!;
    return Math.max(Math.abs(to.x - at.x), Math.abs(to.y - at.y), Math.abs(to.h - at.height));
  }, { timeout: 5_000 }).toBeLessThanOrEqual(slack);
  const told = await flights(main);
  expect(new Set(told.map((t) => t.flight)).size).toBe(1);
  const { flight, to, motion } = told.at(-1)!;
  console.log(`[reattach] told: ${told.map((t) => Math.round(t.to.x)).join(" > ")}`);
  expect({ flight, motion }).toEqual({ flight: FLIGHT, motion: { duration: 400, curve: [0.32, 0.72, 0, 1] } });
  await waitForLayoutSettled(main);
  console.log(`[reattach] places: ${(await main.evaluate(() => (window as unknown as Shell).__places ?? [])).join(" | ")}`);
  const box = (await tabOf(main, id).first().boundingBox())!;
  const off = Math.max(Math.abs(to.x - box.x), Math.abs(to.y - box.y), Math.abs(to.h - box.height));
  expect(off, `asked for ${JSON.stringify(to)}, the tab is at ${JSON.stringify(box)}`).toBeLessThanOrEqual(slack);
  expect(Math.abs(to.w - box.width)).toBeLessThanOrEqual(60);
  expect(to.view).toBe(1440);
}
const opacityOf = (main: Page, id: string) => tabOf(main, id).first().evaluate((el) => Number(getComputedStyle(el).opacity));

for (const kind of KINDS) {
  test(`${kind}: back in front, and the window flies to its tab`, async ({ context }) => {
    const main = await openMain(context, INSIDE.includes(kind));
    await main.evaluate(() => { document.documentElement.dataset.flies = "yes"; });
    const torn = await tear(context, main, [tornId(kind)]);
    await rowOf(main, OTHER).click();
    await expect(tabOf(main, homeIds(kind)).filter({ visible: true })).toHaveCount(0);
    await watchForFlashes(main, torn);
    report(kind, await bringBack(main, torn, homeIds(kind)));
    // Inside a project the strip makes its last 12 to 23 px as the picture is gone.
    await expectLanding(main, homeIds(kind), INSIDE.includes(kind) ? 25 : 2);
    await expect.poll(() => opacityOf(main, homeIds(kind))).toBe(1);
    await shot(main, `back-${kind.replace(" ", "-")}`);
    expect(await main.evaluate(() => (window as unknown as Shell).__grey), "the picture sets off for a chat still grey").toBe(false);
    // The last tab of its window: the window has nothing left and closes.
    expect((await calls(torn, "window_show_pane")).at(-1)).toMatchObject({ flight: { last: true } });
    await expect.poll(async () => (await calls(torn, "window_close_self")).length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(await torn.evaluate(() => (window as unknown as Shell).__welcome ?? false), "the emptied window greets the person").toBe(false);
  });
}

test("a project still to load: its tab is in front at once, and the picture lands beside it at worst", async ({ context }) => {
  const main = await openMain(context);
  await main.evaluate(() => { document.documentElement.dataset.flies = "yes"; });
  const torn = await tear(context, main, [chatId]);
  await rowOf(main, OTHER).click();
  const id = homeIds("project chat");
  report("project to load", await bringBack(main, torn, id));
  // The last of its neighbours can come after the picture has landed.
  await expectLanding(main, id, 80);
});

test("three tabs: the one in front goes, the window stays with the others", async ({ context }) => {
  const main = await openMain(context);
  const torn = await tear(context, main, [looseId, projectPaneId, otherId]);
  await expect(tabOf(torn, projectPaneId).first()).toBeVisible({ timeout: 15_000 });
  await tabOf(torn, looseId).first().click();
  report("one of three", await bringBack(main, torn, looseId));
  await expectLanding(main, looseId);
  expect((await calls(torn, "window_show_pane")).at(-1)).toMatchObject({ flight: { last: false } });
  await expect(tabOf(torn, looseId)).toHaveCount(0, { timeout: 15_000 });
  await expect(tabOf(torn, projectPaneId).first()).toBeVisible();
  await expect(tabOf(torn, otherId).first()).toBeVisible();
  await expect(torn.getByTestId("window-reattach")).toBeVisible();
  expect(await calls(torn, "window_close_self")).toEqual([]);
});

test("a shell that never answers holds nothing back", async ({ context }) => {
  const main = await openMain(context);
  await main.evaluate(() => { document.documentElement.dataset.flies = "never"; });
  const torn = await tear(context, main, [looseId]);
  await rowOf(main, OTHER).click();
  expect(await bringBack(main, torn, looseId)).toBeLessThan(1_500);
  // Out of sight at most until the picture would have been on it.
  await expect.poll(() => opacityOf(main, looseId), { timeout: 1_500, intervals: [50] }).toBe(1);
});

test("less motion asked of the system: the tab comes back, nothing flies", async ({ context }) => {
  const main = await openMain(context);
  const torn = await tear(context, main, [looseId]);
  await torn.emulateMedia({ reducedMotion: "reduce" });
  await rowOf(main, OTHER).click();
  await bringBack(main, torn, looseId);
  expect((await calls(torn, "window_show_pane")).at(-1)).toEqual({ label: "main", pane: looseId, adopt: true, data: null });
  expect(await flights(main)).toEqual([]);
  expect(await opacityOf(main, looseId)).toBe(1);
});
