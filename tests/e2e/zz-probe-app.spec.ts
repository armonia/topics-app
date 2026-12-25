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

for (const variant of ["click", "pageReload", "fetchReloadThenClick", "fetchThenPageReload"] as const) {
test(`probe ${variant}`, async ({ page }) => {
  test.setTimeout(90_000);
  const out: string[] = [];
  const failed = new Set<string>();
  page.on("requestfailed", (r) => { if (r.url().includes("/assets/") && !r.url().includes("?")) failed.add(new URL(r.url()).pathname); });
  await page.goto(door.origin);
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  await serviceWorkerActivated(page);
  await page.reload();
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  const open = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: "connections" } })));
  door.down();
  await open();
  const reload = page.locator('button:not([data-testid="bundle-stale-reload"])').filter({ hasText: /^(Ricarica|Reload)$/ });
  await expect(reload).toBeVisible({ timeout: 45_000 });
  door.up();
  const urls = [...failed];
  if (variant.startsWith("fetch")) {
    out.push(await page.evaluate(async (list) => (await Promise.all(list.map((u) => fetch(u, { cache: "reload" }).then(async (r) => { await r.arrayBuffer(); return r.status; }, (e) => e.message)))).join(","), urls));
  }
  if (variant === "pageReload" || variant === "fetchThenPageReload") await page.reload();
  else await reload.click();
  await page.waitForTimeout(2_000);
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  const results = await page.evaluate(async (list) => Promise.all(list.map((u) => Promise.race([
    import(u).then(() => "ok", (e) => "FAIL " + e.message),
    new Promise<string>((r) => setTimeout(() => r("HANG"), 6000)),
  ]).then((v) => `${u.split("/").pop()}=${v.slice(0, 12)}`))), urls);
  await open();
  await page.waitForTimeout(4_000);
  console.log(`PROBE ${variant} panel=${await page.getByTestId("home-panel-connections").isVisible()} ${out.join(" ")} ${results.join(" ")}`);
});
}
