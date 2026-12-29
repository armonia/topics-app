/**
 * "Riporta" from a torn-off window: where the tab goes, whether it is in front, in
 * how long, and the flight that shows it. Two pages on one server, the shell faked;
 * what the fake relays, the real one relays the same way.
 *
 * @covers WINDOW-07
 * @covers WINDOW-09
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
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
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
type Shell = Window & { __calls: { cmd: string; args: Record<string, unknown> }[]; __relay?: (args: unknown) => void; __front?: number };

/** The tab's id in the window it comes back to: inside its project it can have another one. */
const homeIds = (kind: Kind) => ({
  "loose chat": looseId, "project chat": `chat:${chatId}`, project: projectPaneId, terminal: `terminal:${sessionId}`, browser: BROWSER_TAB,
}[kind]);
const tornId = (kind: Kind) => (kind === "project chat" ? chatId : homeIds(kind));

async function openMain(context: BrowserContext): Promise<Page> {
  const main = await openWindow(context, "main");
  await goToApp(main);
  await expect(rowOf(main, LOOSE)).toBeVisible({ timeout: 15_000 });
  await main.getByTestId("project-toggle-sito-demo").click();
  await expect(rowOf(main, IN_PROJECT)).toBeVisible({ timeout: 15_000 });
  return main;
}

/** Tears `ids` off into one window, which passes its requests on at once, as the shell does. */
async function tear(context: BrowserContext, main: Page, ids: string[]): Promise<Page> {
  await main.evaluate((paneIds) => window.dispatchEvent(new CustomEvent("topics:tear-off", { detail: { paneIds }, cancelable: true })), ids);
  const { page: torn } = await openAsked(context, main);
  await expect(tabOf(torn, ids[0]).first()).toBeAttached({ timeout: 15_000 });
  await torn.exposeFunction("__relay", (args: { pane: string; adopt: boolean; data: unknown; flight?: boolean }) =>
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
    if (tab) (window as unknown as Shell).__front = Date.now();
    else requestAnimationFrame(look);
  };
  look();
}, id);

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

for (const kind of KINDS) {
  test(`${kind}: back in front`, async ({ context }) => {
    const main = await openMain(context);
    const torn = await tear(context, main, [tornId(kind)]);
    await rowOf(main, OTHER).click();
    await expect(tabOf(main, homeIds(kind))).toHaveCount(0);
    report(kind, await bringBack(main, torn, homeIds(kind)));
    await shot(main, `back-${kind.replace(" ", "-")}`);
    // The last tab of its window: the window has nothing left and closes.
    await expect.poll(async () => (await calls(torn, "window_close_self")).length, { timeout: 15_000 }).toBeGreaterThan(0);
  });
}

test("three tabs: the one in front goes, the window stays with the others", async ({ context }) => {
  const main = await openMain(context);
  const torn = await tear(context, main, [looseId, projectPaneId, otherId]);
  await expect(tabOf(torn, projectPaneId).first()).toBeVisible({ timeout: 15_000 });
  await tabOf(torn, looseId).first().click();
  report("one of three", await bringBack(main, torn, looseId));
  await expect(tabOf(torn, looseId)).toHaveCount(0, { timeout: 15_000 });
  await expect(tabOf(torn, projectPaneId).first()).toBeVisible();
  await expect(tabOf(torn, otherId).first()).toBeVisible();
  await expect(torn.getByTestId("window-reattach")).toBeVisible();
  expect(await calls(torn, "window_close_self")).toEqual([]);
});
