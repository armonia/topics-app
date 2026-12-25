/**
 * @covers BUNDLE-TOAST-02
 */
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { serviceWorkerActivated } from "./helpers/service-worker";
import { E2E_PORT } from "./helpers/test-server";

hermetic(test);
// The finding is on the app as people run it: the shipped worker in control.
test.use({ serviceWorkers: "allow" });

/**
 * The app behind a door of its own: `down` cuts every connection and refuses the
 * next ones, the way a server that is restarting does, without touching the
 * shared test server.
 */
async function startDoor() {
  const open = new Set<Socket>();
  let isDown = false;
  const server = createServer((client) => {
    if (isDown) return void client.destroy();
    const upstream = connect(E2E_PORT, "127.0.0.1");
    for (const socket of [client, upstream]) {
      open.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => { open.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const cut = () => { for (const socket of open) socket.destroy(); };
  return {
    origin: `http://localhost:${(server.address() as AddressInfo).port}`,
    down() { isDown = true; cut(); },
    up() { isDown = false; },
    async stop() { cut(); await new Promise<void>((done) => server.close(() => done())); },
  };
}

let door: Awaited<ReturnType<typeof startDoor>>;
test.beforeEach(async () => { door = await startDoor(); });
test.afterEach(async () => { await door.stop(); });

const sidebar = (page: Page) => page.locator('[aria-label="Topics sidebar"]');

test("a panel first opened with the server down opens with one Reload once it is back", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "BUNDLE-TOAST-02" });
  // What the engine did with each asset: the reason of a red is read from here.
  const log: string[] = [];
  const note = (line: string) => { log.push(`${new Date().toISOString().slice(11, 23)} ${line}`); };
  page.on("console", (m) => { if (m.type() === "error") note(`console ${m.text()}`); });
  page.on("request", (r) => { if (r.url().includes("/assets/")) note(`request ${r.url()}`); });
  page.on("requestfailed", (r) => note(`failed ${r.url()} ${r.failure()?.errorText}`));
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) note(`navigated ${f.url()}`); });

  await page.goto(door.origin);
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  await serviceWorkerActivated(page);
  await page.reload();
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);

  try {
    door.down();
    note("server down");
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: "connections" } }));
    });
    const reload = page.getByRole("button", { name: /^(Ricarica|Reload)$/ }).filter({ hasNot: page.getByTestId("bundle-stale-reload") }).and(page.locator(':not([data-testid="bundle-stale-reload"])'));
    // The worker retries a chunk for ~7 s before it gives up.
    await expect(reload).toBeVisible({ timeout: 45_000 });
    await expect.soft(sidebar(page), "only the panel breaks: the sidebar stays").toBeVisible();

    door.up();
    note("server up");
    await reload.click();
    // TEMP PROBE (removed before delivery): on a red, does reopening by hand work?
    await page.waitForTimeout(3_000);
    if (!(await page.getByTestId("home-panel-connections").isVisible())) {
      for (const [n, tab] of [[1, page], [2, page], [3, await page.context().newPage()]] as const) {
        if (n === 3) await tab.goto(door.origin);
        await expect(sidebar(tab)).toBeVisible({ timeout: 20_000 });
        await tab.waitForTimeout(1_000);
        await tab.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: "connections" } })));
        await tab.waitForTimeout(5_000);
        const open = await tab.getByTestId("home-panel-connections").isVisible();
        const text = open ? await tab.getByTestId("home-panel-connections").innerText() : await tab.locator("body").innerText();
        note(`probe ${n}: panel=${open} ${text.slice(0, 300).replace(/\n/g, " | ")}`);
        console.log(log.slice(-40).join("\n"));
      }
    }
    await expect(page.getByTestId("home-panel-connections").getByTestId(/^connections-(list|empty)$/)).toBeVisible({ timeout: 20_000 });
    await expect(sidebar(page)).toBeVisible();
  } finally {
    await test.info().attach("engine-log", { body: log.join("\n"), contentType: "text/plain" });
    if (test.info().errors.length > 0) console.log(log.filter((l) => !/ request /.test(l) || /Home|Connections|retry|server/.test(l)).join("\n"));
  }
});
