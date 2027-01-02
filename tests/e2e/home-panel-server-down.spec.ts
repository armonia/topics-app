/**
 * @covers BUNDLE-TOAST-03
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

test("a panel first opened with the server down says so, and opens with no press once it is back", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "BUNDLE-TOAST-03" });
  // The worker holds each request for ~7 s before it gives up, and the panel is asked for several times.
  test.setTimeout(120_000);

  await page.goto(door.origin);
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  await serviceWorkerActivated(page);
  await page.reload();
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);

  door.down();
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-home", { detail: { home: "connections" } }));
  });
  await expect(page.getByRole("heading", { name: /^(Connessione assente|No connection)$/ })).toBeVisible({ timeout: 60_000 });
  await expect.soft(sidebar(page), "only the panel is missing: the sidebar stays").toBeVisible();
  await expect.soft(page.getByText(/^(Nuova versione disponibile|New version available)$/), "nothing about an old build").toHaveCount(0);

  door.up();
  await expect(page.getByTestId("home-panel-connections").getByTestId(/^connections-(list|empty)$/)).toBeVisible({ timeout: 45_000 });
  await expect(sidebar(page)).toBeVisible();
});
