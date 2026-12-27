/** Pictures of the system notices (`ROW_SHOTS=<dir>`), on whichever bundle the suite serves. Not a check: it runs only when asked. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { dropRowScene, openRowScene, seedRowScene, type RowScene } from "./helpers/row-scene";

hermetic(test);
const SHOTS = process.env.ROW_SHOTS;
test.skip(!SHOTS, "pictures only on request");
test.describe.configure({ mode: "serial", timeout: 180_000 });
let scene: RowScene;
test.beforeAll(async ({ request }) => { mkdirSync(SHOTS!, { recursive: true }); scene = await seedRowScene(request); });
test.afterAll(async ({ request }) => { if (scene) await dropRowScene(request, scene); });

const MIN = 60_000;
const heat = (over: object = {}) => ({
  type: "heat:state", level: 3, since: Date.now() - 6 * MIN, resumeAt: Date.now() + 4 * MIN, causeSince: Date.now() - 12 * MIN, waiting: 3, outside: null,
  cause: { name: "swift-build", kind: "compile", project: "app-ricette", sessionKey: null }, paused: [], stuckSince: null, machine: "Mac", ...over,
});
const plan = { type: "provider:hold", window: "five_hour", untilMs: Date.now() + 95 * MIN, reason: "", sinceMs: Date.now() };
const stale = (page: Page) => page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:bundle-stale")));

const VIEWS = [
  { name: "computer", width: 1440, height: 900, touch: false },
  { name: "tablet-834", width: 834, height: 1194, touch: true },
  { name: "telefono", width: 390, height: 844, touch: true },
] as const;

/** The primary's boot wait, as its route answers it. */
const hold = (page: Page, active: boolean) => page.route("**/api/machines/primary-hold", (route) => route.fulfill({ json: { active, epoch: 3, confirmed: [], missing: active ? [{ id: "n1", name: "PC di casa" }] : [] } }));

for (const view of VIEWS) for (const theme of ["dark", "light"] as const) {
  test(`notices ${view.name} ${theme}`, async ({ browser, request }) => {
    test.skip(!!process.env.ROW_ONLY && !`${view.name}-${theme}`.match(new RegExp(process.env.ROW_ONLY)), "not asked");
    const context = await browser.newContext({ viewport: { width: view.width, height: view.height }, hasTouch: view.touch, isMobile: view.touch, deviceScaleFactor: 3, colorScheme: theme });
    const page = await context.newPage();
    try {
      await hold(page, false);
      const app = await openRowScene(page, request, scene, { extra: [heat()] });
      const shoot = async (name: string) => { await page.waitForTimeout(600); await page.screenshot({ path: join(SHOTS!, `${view.name}-${theme}-${name}.png`) }); };
      await page.mouse.move(view.width - 5, view.height / 2);
      await shoot("mac-carico");
      const bar = page.getByTestId("system-notice");
      if (await bar.count() === 0) return; // the bundle of today: the row is in the list
      await bar.click();
      await shoot("mac-carico-aperto");
      await page.keyboard.press("Escape");
      app.send(heat({ cause: null, outside: "Chrome", causeSince: null, resumeAt: null, waiting: 2 }));
      await shoot("mac-carico-chrome");
      app.send(heat());
      app.send(plan);
      await stale(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await shoot("tre-insieme");
      await bar.click();
      await shoot("tre-insieme-aperto");
      await page.keyboard.press("Escape");
      if (view.name === "computer") {
        await page.getByRole("button", { name: "Chiudi la colonna" }).first().click();
        await shoot("colonna-chiusa");
      }
    } finally { await context.close(); }
  });
}

test("notices, each kind alone", async ({ browser, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 3, colorScheme: "dark" });
  const page = await context.newPage();
  try {
    await hold(page, true);
    const app = await openRowScene(page, request, scene);
    const bar = page.getByTestId("system-notice");
    const shoot = async (name: string) => { await page.waitForTimeout(500); if (await bar.count()) await bar.screenshot({ path: join(SHOTS!, `tipo-${name}.png`) }); };
    await page.mouse.move(1200, 400);
    await shoot("scritture-ferme");
    await hold(page, false);
    await page.reload();
    await page.waitForTimeout(1500);
    app.send(heat());
    await shoot("mac-carico");
    app.send(heat({ level: 0 }));
    app.send(plan);
    await shoot("piano");
    app.send({ ...plan, untilMs: null, window: null });
    await stale(page);
    await shoot("versione");
    await page.reload();
    await page.waitForTimeout(1500);
    app.drop();
    await page.waitForTimeout(6000);
    await shoot("collegamento");
  } finally { await context.close(); }
});
