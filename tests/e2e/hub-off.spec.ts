/**
 * WITHOUT THE HUB, NO TRACE (HUBBR-04).
 *
 * The small System pane and the status strip at the foot of the sidebar are
 * retired: what they showed moves to the places of the hub-smistamento change.
 * So with the hub absent, and with the hub down after it answered once, the
 * sidebar is the plain Topics sidebar, the palette has no «Sistema» entry, and
 * the console holds no error. The phone, at 390 px, has nothing above the
 * bottom row either.
 *
 * The hub is a fake (helpers/fake-hub.ts) on the port the test server is told
 * to read (`TOPICS_HUB_URL`): when it is not started nobody answers there, which
 * is the installation without the hub. The real :3360 is never touched. Video
 * on: the recording is the proof.
 *
 * The pictures (`vero-via-sistema-piccolo-*.png`, allow-italian: file names the docs expect) are taken in
 * the mockups' workspace (helpers/shot-scene.ts): projects with their chats in
 * the sidebar and a chat open, so the foot of the sidebar is seen beside the
 * mockup's. With the hub up the row with the name carries the hot quota and
 * nothing sits above it; without the hub it is the plain row.
 *
 * @covers HUBBR-04
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { showPhoneBar } from "./helpers/phone-column";
import { goToApp } from "./helpers";
import { startFakeHub } from "./helpers/fake-hub";
import { canonicalTmpRoot, E2E_BASE } from "./helpers/test-server";
import { openMainChat, seedScene, type Scene } from "./helpers/shot-scene";
import { VIDEO_ON } from "./video-evidence";
import { recordVideoIfAllowed } from "./helpers/recording";
import { openOther } from "./helpers/bell-panel";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 120_000 });

// The words the retired surfaces used to say: none of them may be on screen.
const RETIRED_TEXT = /Tutto ok|Quasi tutto ok|Hub non raggiungibile|Hub raggiungibile in parte|Apri il pannello Sistema/;

/**
 * What the hub could leave in the console, from the first navigation on: every
 * uncaught page error, every console error that names the hub or the System
 * pane, and every request of the page to the hub's proxied routes
 * (`/api/hub/`, `/api/switchboard/`: with the hub down nothing asks them, so
 * one is already a trace). With the hub up, the bell's button counts every
 * row «Ora» lists (one ledger, NOTIF-ONE-02), so it reads in the background
 * the proxy's log (`/api/switchboard/activity` and `/profiles`) and the lists
 * the socket does not carry (`/api/hub/automations`, `/contesto`,
 * `/hub-config`, HUBBR-06): the tests with the hub up let those pass, and
 * want none once it went down. Topics' own snapshot
 * `/api/hub-live`, which the bell's button reads, asks the hub nothing and may
 * pass. Console errors
 * of the engine itself stay out: WebKit on the PC logs its own viewport and
 * WebSocket-extension notices on every page, hub or not, and its
 * «ResizeObserver loop completed» reaches the page as an uncaught error: a
 * browser notice about layout, not an exception of the app.
 */
/**
 * WebKit's word for Topics' own chat stream cut by a reload: with a chat open
 * (the mockups' scene) the reload of the second test aborts that fetch, and
 * WebKit raises it as a page error. It asks the hub nothing.
 */
const RELOAD_CUT = /\/api\/topics\/streaming due to access control checks/;

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error" && /hub|sistema|system/i.test(m.text())) errors.push(m.text()); });
  page.on("pageerror", (e) => { if (!e.message.startsWith("ResizeObserver loop") && !RELOAD_CUT.test(e.message)) errors.push(e.message); });
  page.on("request", (r) => { if (/^\/api\/(hub|switchboard)(\/|$)/.test(new URL(r.url()).pathname)) errors.push(`request ${r.url()}`); });
  return errors;
}

/** With the hub up, the bell's button reads these in the background to count its rows (HUBBR-06, NOTIF-ONE-02): not a trace. */
const BELL_READS = /^request http:\/\/[^/]+\/api\/(switchboard\/(activity|profiles)|hub\/(automations|contesto|hub-config))$/;
const withoutBellReads = (errors: string[]): string[] => errors.filter((e) => !BELL_READS.test(e));

/** The live reader's snapshot: which topics read, which are in error. */
async function hubLive(request: APIRequestContext): Promise<Record<string, { data?: unknown; error?: string }>> {
  const resp = await request.get(`${E2E_BASE}/api/hub-live`);
  expect(resp.ok()).toBe(true);
  return (await resp.json()) as Record<string, { data?: unknown; error?: string }>;
}

async function expectNoHubTrace(page: Page) {
  await expect(page.getByTestId("system-strip")).toHaveCount(0);
  await expect(page.getByTestId("system-pane")).toHaveCount(0);
  await expect(page.getByTestId("pane-tab-__system__")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(RETIRED_TEXT);
}

async function expectNoPaletteEntry(page: Page) {
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByTestId("command-palette");
  await expect(palette).toBeVisible();
  await palette.getByTestId("browser-new-tab-input").fill("Sistema");
  await expect(palette.getByRole("option").first(), "the field has answered").toBeVisible();
  await expect(palette.locator('[data-value="system"]')).toHaveCount(0);
  await expect(palette).not.toContainText("agenti, allarmi e automazioni");
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
}

test.describe("Without the hub, no trace", () => {
  let scene: Scene | null = null;
  test.beforeAll(async ({ request }) => {
    scene = await seedScene(request, `${canonicalTmpRoot()}/e2e-hub-off-${Date.now().toString(36)}`);
  });
  test.afterAll(async ({ request }) => {
    await scene?.cleanup(request);
  });

  test("desktop, no hub: no strip, no palette entry, no console error", async ({ page, request }, testInfo) => {
    // The condition this test claims: nobody answers on the hub's address.
    const snap = await hubLive(request);
    expect(snap.pace?.data).toBeUndefined();
    expect(typeof snap.pace?.error).toBe("string");

    const errors = collectErrors(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "dark" });
    await goToApp(page);
    await openMainChat(page, scene!);
    await expect(page.getByLabel("Topics sidebar")).toBeVisible();
    await expectNoHubTrace(page);
    // The row is the self-check's too: present without the hub, with no hub data in it.
    await expect(page.getByTestId("sidebar-agents")).toBeVisible();
    await page.mouse.move(0, 0);
    await page.screenshot({ path: testInfo.outputPath("vero-via-sistema-piccolo-senza-hub-scuro.png") });

    await expectNoPaletteEntry(page);
    expect(errors).toEqual([]);
  });

  test("desktop, hub up and then down: the sidebar stays the same, no console error", async ({ page, request }, testInfo) => {
    const hub = await startFakeHub();
    try {
      // The hub answers: the reader holds its data.
      await expect.poll(async () => (await hubLive(request)).pace?.data !== undefined, { timeout: 20_000 }).toBe(true);
      const errors = collectErrors(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      await openMainChat(page, scene!);
      await expectNoHubTrace(page);
      await expect(page.getByTestId("sidebar-agents")).toBeVisible();
      await page.emulateMedia({ colorScheme: "dark" });
      await page.mouse.move(0, 0);
      await page.screenshot({ path: testInfo.outputPath("vero-via-sistema-piccolo-scuro.png") });
      await page.emulateMedia({ colorScheme: "light" });
      await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
      await page.screenshot({ path: testInfo.outputPath("vero-via-sistema-piccolo-chiaro.png") });
      await page.emulateMedia({ colorScheme: "dark" });

      // The hub stops answering: the reader says so, and a reload shows the
      // same sidebar as before.
      await hub.close();
      await expect.poll(async () => typeof (await hubLive(request)).pace?.error, { timeout: 20_000 }).toBe("string");
      // Before the reload, only the bell's background reads may have passed.
      expect(withoutBellReads(errors)).toEqual([]);
      errors.length = 0;
      await page.reload();
      await expect(page.getByLabel("Topics sidebar")).toBeVisible({ timeout: 30_000 });
      await expectNoHubTrace(page);
      // A page loaded with the hub down has never read it: the row stays, with no hub trace.
      await expect(page.getByTestId("sidebar-agents")).toBeVisible();
      await expectNoPaletteEntry(page);
      expect(errors).toEqual([]);
    } finally {
      await hub.close().catch(() => {});
    }
  });

for (const whole of [false, true]) {
  test(`desktop, hub up then down in one window: its rows go, and a silent hub is not asked, not even on «Retry»${whole ? " @nightly @webkit-only" : ""}`, async ({ page, request }, testInfo) => {
    let hub = await startFakeHub();
    try {
      await expect.poll(async () => (await hubLive(request)).pace?.data !== undefined, { timeout: 20_000 }).toBe(true);
      // Every read the hub did not answer: the browser writes each one in the console by itself.
      const unanswered: string[] = [];
      page.on("response", (r) => { if (r.status() >= 400 && /^\/api\/(hub|switchboard)\//.test(new URL(r.url()).pathname)) unanswered.push(r.url()); });
      const asked = collectErrors(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await goToApp(page);
      await openMainChat(page, scene!);
      await page.getByTestId("inbox-button").click();
      const panel = page.getByTestId("inbox-panel");
      // The failed automation comes from one list of the hub, the rules that disagree from another.
      const failed = panel.locator('[data-source="failed"]').first();
      const disagree = panel.locator('[data-source="contradiction"]').first();
      await openOther(page, "look");
      await expect(failed).toBeVisible({ timeout: 20_000 });
      await expect(disagree).toBeAttached();
      await page.screenshot({ path: testInfo.outputPath("bell-hub-up.png") });

      await hub.close();
      const retry = panel.getByTestId("bell-hub-retry");
      await expect(retry).toBeVisible({ timeout: 30_000 });
      await expect(failed).toHaveCount(0);
      await expect(disagree).toHaveCount(0);
      // «Retry» while the hub is still down asks Topics whether it is back, never the hub.
      asked.length = 0;
      const snapshot = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/hub-live");
      await retry.click();
      await snapshot;
      await expect(retry).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath("bell-hub-down.png") });
      expect(asked).toEqual([]);
      expect(unanswered).toEqual([]);
      // Without a browser: `useBellHub.recovery.test.tsx`.
      if (!whole) return;

      hub = await startFakeHub();
      await openOther(page, "look");
      await expect(failed).toBeVisible({ timeout: 40_000 });
      await expect(disagree).toBeAttached();
      await expect(retry).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("bell-hub-back.png") });
      expect(unanswered).toEqual([]);
    } finally {
      await hub.close().catch(() => {});
    }
  });
}

  test("phone, 390 px, hub up: the chats and the bottom row, nothing above it", async ({ browser, request }, testInfo) => {
    const hub = await startFakeHub();
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark", locale: "it-IT",
      ...recordVideoIfAllowed({ dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } }),
    });
    const page = await ctx.newPage();
    try {
      await expect.poll(async () => (await hubLive(request)).pace?.data !== undefined, { timeout: 20_000 }).toBe(true);
      const errors = collectErrors(page);
      await page.goto("/");
      await showPhoneBar(page);
      await expect(page.getByTestId("project-toggle-acme-web")).toBeVisible({ timeout: 20_000 });
      await expectNoHubTrace(page);
      await page.screenshot({ path: testInfo.outputPath("vero-via-sistema-piccolo-telefono.png") });
      expect(withoutBellReads(errors)).toEqual([]);
    } finally {
      await ctx.close();
      await hub.close().catch(() => {});
    }
  });

  test("phone, 390 px, no hub: nothing above the bottom row", async ({ browser }, testInfo) => {
    const ctx = await browser.newContext({
      baseURL: E2E_BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark",
      ...recordVideoIfAllowed({ dir: testInfo.outputPath("phone-video"), size: { width: 390, height: 844 } }),
    });
    const page = await ctx.newPage();
    try {
      const errors = collectErrors(page);
      await page.goto("/");
      await showPhoneBar(page);
      await expectNoHubTrace(page);
      await page.screenshot({ path: testInfo.outputPath("vero-via-sistema-piccolo-senza-hub-telefono.png") });
      expect(errors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
