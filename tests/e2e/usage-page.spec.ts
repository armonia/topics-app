/**
 * THE USAGE PAGE (USAGE-40): how much is left and does it last, who is using
 * it, is it faster than usual; the rest waits closed. On the fake hub and
 * proxy (helpers/fake-hub.ts), placeholder names only.
 *
 * `USAGE_ANSWER` may name a file with the three windows as the server answers
 * them (names already replaced), to look at the page with real proportions;
 * `USAGE_PROFILES` the same for the accounts.
 *
 * @covers USAGE-40
 */
import { existsSync, readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { resetPaneStore } from "./helpers/api-fixtures";
import { openSceneInSidebar, seedScene, type Scene } from "./helpers/shot-scene";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE, canonicalTmpRoot } from "./helpers/test-server";
import { quotaUseAnswer } from "./helpers/quota-use-answer";
import type { QuotaUse } from "../../shared/quota-use";

hermetic(test);
test.describe.configure({ mode: "serial", timeout: 150_000 });

const fromFile = (name: string): unknown => {
  const path = process.env[name];
  return path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};

async function stub(page: Page, answer: (days: number) => { status: number; body: unknown }): Promise<void> {
  await page.route("**/api/usage/quota?*", async (route) => {
    const { status, body } = answer(Number(new URL(route.request().url()).searchParams.get("days")));
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  const profiles = fromFile("USAGE_PROFILES");
  if (profiles) await page.route("**/api/switchboard/profiles", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(profiles) }));
}
const real = fromFile("USAGE_ANSWER") as Record<string, unknown> | null;
const good = (days: number) => {
  const answer = (real?.[days] ?? quotaUseAnswer(days)) as QuotaUse;
  return { status: 200, body: { ...answer, at: Date.now(), pace: { ...answer.pace, lastReadMs: Date.now() - 180_000 } } };
};

async function openPage(page: Page): Promise<void> {
  await page.goto("/");
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
    return document.querySelector('[data-testid="hub-usage-section"]') !== null;
  }), { timeout: 40_000 }).toBe(true);
}

const SIZES = [
  { name: "1440-chiaro", width: 1440, height: 900, dark: false, touch: false },
  { name: "1440-scuro", width: 1440, height: 900, dark: true, touch: false },
  { name: "390-chiaro", width: 390, height: 844, dark: false, touch: true },
  { name: "390-scuro", width: 390, height: 844, dark: true, touch: true },
  { name: "375-chiaro", width: 375, height: 812, dark: false, touch: true },
  { name: "3440-chiaro", width: 3440, height: 1440, dark: false, touch: false },
  { name: "768-chiaro", width: 768, height: 1024, dark: false, touch: true },
  { name: "1280-chiaro", width: 1280, height: 800, dark: false, touch: false },
];
const context = (browser: Browser, s: (typeof SIZES)[number]) => browser.newContext({
  baseURL: E2E_BASE, viewport: { width: s.width, height: s.height }, hasTouch: s.touch, isMobile: s.touch && s.width < 500, colorScheme: s.dark ? "dark" : "light", locale: "it-IT", timezoneId: "Europe/Rome",
});

test.describe("the usage page", () => {
  let hub: FakeHub | null = null;
  let scene: Scene | null = null;
  test.beforeAll(async ({ request }: { request: APIRequestContext }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-usage-page-${Date.now().toString(36)}`);
    hub = await startFakeHub();
    await expect.poll(async () => {
      const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown[] }>;
      return Array.isArray(snap.pace?.data);
    }, { timeout: 30_000 }).toBe(true);
  });
  test.afterAll(async ({ request }) => { await hub?.close(); await scene?.cleanup(request); });
  test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); await openSceneInSidebar(request, scene!); });

  for (const size of SIZES) {
    test(`three answers in order, one list, details closed: ${size.name}`, async ({ browser }, info) => {
      const ctx = await context(browser, size);
      const page = await ctx.newPage();
      await stub(page, good);
      try {
        await openPage(page);
        const pane = page.getByTestId("hub-usage-section");
        await expect(pane.getByTestId("usage-left-title")).toBeVisible({ timeout: 30_000 });
        await expect(pane.getByTestId("usage-who-total")).toBeVisible();
        const [left, who, speed, details] = await Promise.all(["usage-left", "usage-who", "usage-speed", "usage-details"].map((id) => pane.getByTestId(id).boundingBox()));
        expect(who!.y).toBeGreaterThan(left!.y + left!.height - 1);
        expect(details!.y).toBeGreaterThan(Math.max(who!.y + who!.height, speed!.y + speed!.height) - 1);
        await expect(pane.getByTestId("usage-who")).toHaveCount(1);
        await expect(pane.getByTestId("hub-usage-chart")).toHaveCount(0);
        // Nobody with a plan ever reads money.
        await expect(pane).not.toContainText(/[€$]/);
        // Nothing wider than the pane, and no word cut in the headline.
        expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        // Every name whole, and no note over a name.
        const clashes = await pane.evaluate((el) => [...el.querySelectorAll('[data-testid="usage-row"], [data-testid="usage-account"]')].flatMap((row) => {
          const cells = [...row.children].filter((c) => (c as HTMLElement).offsetParent && c.textContent).map((c) => c.getBoundingClientRect());
          const name = row.querySelector<HTMLElement>("[data-cut-hint]")!;
          const over = cells.some((c, i) => i > 0 && c.left < cells[i - 1]!.right - 1);
          return over || name.scrollWidth > name.clientWidth ? [row.textContent] : [];
        }));
        expect(clashes).toEqual([]);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: info.outputPath(`${size.name}.png`) });
        if (size.touch) {
          const small = await pane.evaluate((el) => [...el.querySelectorAll("button")].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44 && !b.classList.contains("tap-expand-y")).map((b) => b.textContent));
          expect(small).toEqual([]);
          // The period is words and an arrow: no box, and air before the choices under it.
          const period = pane.getByTestId("usage-period");
          await expect(period).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
          await expect(period).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
          const words = await period.locator("span").first().boundingBox();
          const choices = await pane.getByTestId("usage-view").boundingBox();
          expect(choices!.y - (words!.y + words!.height)).toBeGreaterThanOrEqual(8);
          await pane.getByTestId("usage-who").scrollIntoViewIfNeeded();
          await pane.getByTestId("usage-who").evaluate((el) => el.scrollIntoView({ block: "start" }));
          await page.screenshot({ path: info.outputPath(`${size.name}-lista.png`) });
        }
        await pane.getByTestId("usage-row").first().click();
        await expect(pane.getByTestId("usage-facts")).toBeVisible();
        await page.screenshot({ path: info.outputPath(`${size.name}-aperta.png`) });
        await pane.getByTestId("usage-details-toggle").click();
        for (const id of ["tokens", "models", "folders", "yield", "board"]) await pane.getByTestId(`usage-detail-${id}`).click();
        await expect(pane.getByTestId("hub-usage-saving")).not.toContainText("di una settimana");
        expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await pane.getByTestId("usage-details").evaluate((el) => el.scrollIntoView({ block: "start" }));
        await page.screenshot({ path: info.outputPath(`${size.name}-dettagli.png`) });
      } finally { await ctx.close(); }
    });
  }

  test("several accounts end one after the other: the one that reaches its renewal is named and in sight", async ({ browser }, info) => {
    const accounts = hub!.proxy.accounts;
    const before = [...accounts];
    const week = (label: string, used: number, priority: number) => ({ ...before[1]!, name: `prof-${label}`, label: `${label}@example.com`, week: used, priority, isActive: label === "primo", modelBlocks: [] });
    accounts.splice(0, accounts.length, week("primo", 98, 9), week("secondo", 95, 8), week("terzo", 94, 7), week("quarto", 10, 6), week("vuoto", 100, 5));
    try {
      for (const size of [{ ...SIZES[3]!, name: "in-fila-390" }, { ...SIZES[0]!, name: "in-fila-1440" }]) {
        const ctx = await context(browser, size);
        const page = await ctx.newPage();
        await stub(page, good);
        try {
          await openPage(page);
          await expect(page.getByTestId("usage-left-title")).toHaveText("La quota basta fino al rinnovo", { timeout: 30_000 });
          await expect(page.getByTestId("usage-left-body")).toHaveText(/^primo@example\.com finisce .+, poi Topics passa da solo agli altri: quarto@example\.com arriva al rinnovo\.$/, { timeout: 30_000 });
          await expect(page.getByTestId("usage-account").filter({ hasText: "quarto@example.com" }), "in sight with nothing opened").toBeVisible();
          await expect(page.getByTestId("usage-other-accounts")).toHaveText(/Altri 4 account\s*3 con quota/);
          await page.screenshot({ path: info.outputPath(`${size.name}.png`) });
        } finally { await ctx.close(); }
      }
    } finally { accounts.splice(0, accounts.length, ...before); }
  });

  test("the four views say the same total, and every row percent adds up to it", async ({ browser }) => {
    const ctx = await context(browser, SIZES[0]!);
    const page = await ctx.newPage();
    await stub(page, (days) => ({ status: 200, body: quotaUseAnswer(days) }));
    try {
      await openPage(page);
      const who = page.getByTestId("usage-who");
      await expect(who.getByTestId("usage-who-total")).toContainText("circa una settimana e mezza di un account", { timeout: 30_000 });
      for (const view of ["project", "account", "model", "person"]) {
        await who.getByTestId(`usage-view-${view}`).click();
        await expect(who).toHaveAttribute("data-view", view);
        const more = who.getByTestId("usage-who-more");
        if (await more.count()) await more.click();
        const shown = await who.getByTestId("usage-row").evaluateAll((rows) => rows.reduce((s, r) => s + (Number.parseInt(r.lastElementChild!.textContent!, 10) || 0), 0));
        expect(shown, view).toBe(146);
      }
    } finally { await ctx.close(); }
  });

  test("a reading that failed is said, with the way to ask again; it is never a zero", async ({ browser }, info) => {
    const ctx = await context(browser, SIZES[0]!);
    const page = await ctx.newPage();
    let broken = true;
    await stub(page, (days) => (broken ? { status: 500, body: { error: "no" } } : { status: 200, body: quotaUseAnswer(days) }));
    try {
      await openPage(page);
      const who = page.getByTestId("usage-who");
      await expect(who).toHaveAttribute("data-read", "failed", { timeout: 30_000 });
      await expect(who).toContainText("Non riesco a leggere i consumi");
      await expect(who).not.toContainText("0%");
      await expect(page.getByTestId("usage-left-title")).toHaveText("Non posso dire se la quota basta");
      await expect(page.getByTestId("usage-left-body")).toContainText("Non riesco a leggere");
      await page.screenshot({ path: info.outputPath("lettura-fallita.png") });
      broken = false;
      await who.getByTestId("read-again").click();
      await expect(who.getByTestId("usage-who-total")).toBeVisible();
    } finally { await ctx.close(); }
  });
});
