/**
 * disk-space.spec.ts: the Disk space screen with two machines, this computer and
 * a paired node. The node measures itself and only sends the result, so here it
 * is a small server with a fixed map. Proved: each machine shows its disk with
 * the unexplained part on its own line, a use opens down to the folder, what grew
 * names who wrote it, and this computer answers from its saved measure.
 *
 * Nothing is measured on purpose: a round walks the real disk of the runner.
 *
 * @covers SYSTEM-DISK-11
 */
import { test as base, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { openHomePanel } from "./helpers/user-menu";
import { E2E_BASE } from "./helpers/test-server";
import { videoAt } from "./video-evidence";

const test = base;
hermetic(test);
test.use({ video: videoAt("on", { width: 1360, height: 860 }), viewport: { width: 1360, height: 860 } });

const GB = 1024 ** 3;
const AT = "2026-01-01T10:00:00.000Z";
const folder = (path: string, name: string, gb: number, children: unknown[] = []) =>
  ({ path, name, bytes: gb * GB, reclaimBytes: (gb - 1) * GB, unreadable: 0, measuredAt: AT, children });
const NODE_MAP = {
  scanner: true, measuring: true, paused: true, progress: { read: 5, total: 22 }, measuredAt: AT,
  volumes: [{
    mount: "D:\\", totalBytes: 1000 * GB, freeBytes: 400 * GB, usedBytes: 600 * GB,
    uses: [{ use: "games", bytes: 200 * GB, partial: false, folders: [{ ...folder("D:\\Games", "D:\\Games", 200, [folder("D:\\Games\\Library", "Library", 150)]), rest: { count: 7, bytes: 50 * GB } }] },
      { use: "messages", bytes: null, partial: true, folders: [] }],
    unmeasuredBytes: 400 * GB, overcountBytes: 0, grownBytes: 30 * GB, unmeasuredGrownBytes: 5 * GB, sinceHours: 24,
  }],
  growth: [{ path: "D:\\Games\\Library", use: "games", bytes: 25 * GB, sinceHours: 24, writer: { project: "e2e-disk-project" } }],
};

const DEVICE_COOKIE = "d".repeat(32);
const NODE_NAME = "e2e-disk-node";

const handler: Parameters<typeof createServer>[1] = (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  if (req.method === "POST" && url.pathname === "/api/auth/pair/request") return send(200, { requestId: "r", claim: "c", code: "123456", name: NODE_NAME, expiresInMs: 60_000 });
  if (req.method === "GET" && url.pathname === "/api/auth/pair/status") return send(200, { state: "approved", name: NODE_NAME }, { "Set-Cookie": `topics_device=${DEVICE_COOKIE}; Path=/; HttpOnly` });
  if (req.method === "GET" && url.pathname === "/api/version") return send(200, { version: "9.9.9" });
  if (req.method === "GET" && url.pathname === "/api/disk-space/map") return send(200, NODE_MAP);
  send(404, { error: "no" });
};

let server: Server;
let machineId = "";

test.describe("Disk space, two machines", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async ({ request }) => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const { pairingId } = (await (await request.post(`${E2E_BASE}/api/machines/pair`, { data: { baseUrl } })).json()) as { pairingId: string };
    const done = (await (await request.get(`${E2E_BASE}/api/machines/pair/${pairingId}`)).json()) as { state: string; machine: { id: string } };
    expect(done.state).toBe("approved");
    machineId = done.machine.id;
    await request.patch(`${E2E_BASE}/api/machines/${machineId}`, { data: { name: NODE_NAME } });
  });

  test.afterAll(async ({ request }) => {
    if (machineId) await request.delete(`${E2E_BASE}/api/machines/${machineId}`).catch(() => {});
    server.close();
    server.closeAllConnections();
  });

  test("each machine shows its disk, what is not measured, the folders and what grew", async ({ page, request }, testInfo) => {
    // The node's map arrives behind the first answer.
    await expect.poll(async () => {
      const body = (await (await request.get(`${E2E_BASE}/api/disk-space/machines`)).json()) as { peers: Array<{ name: string; state: string }> };
      return body.peers.find((p) => p.name === NODE_NAME)?.state;
    }, { timeout: 30_000 }).toBe("ok");
    const answer = (await (await request.get(`${E2E_BASE}/api/disk-space/machines`)).json()) as {
      map: { volumes: Array<{ usedBytes: number; unmeasuredBytes: number; overcountBytes: number; uses: Array<{ bytes: number }> }> };
    };
    for (const v of answer.map.volumes) {
      expect(v.uses.reduce((sum, u) => sum + u.bytes, 0) + v.unmeasuredBytes - v.overcountBytes).toBe(v.usedBytes);
    }

    await goToApp(page);
    const panel = await openHomePanel(page, "disk");
    await expect(panel.getByTestId("disk-volume").first()).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByTestId("disk-unmeasured").first()).toBeVisible();
    await expect(panel.getByTestId("disk-machine")).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath("1-this-computer.png") });

    await panel.getByTestId("disk-machine").filter({ hasText: NODE_NAME }).click();
    const volume = panel.getByTestId("disk-volume");
    await expect(volume).toHaveAttribute("data-mount", "D:\\");
    // A round that waits for a busy computer says how far it got.
    await expect(panel.getByTestId("disk-progress")).toContainText(/5 .* 22/);
    await expect(volume.getByTestId("disk-free")).toContainText("400 GB");
    await expect(volume.getByTestId("disk-unmeasured")).toContainText("400 GB");
    const games = volume.locator('[data-testid="disk-use"][data-use="games"]');
    await games.getByRole("button").first().click();
    await games.getByTestId("disk-folder").first().getByRole("button").first().click();
    const leaf = volume.getByTestId("disk-folder").filter({ hasText: "Library" }).last();
    await expect(leaf).toContainText("150 GB");
    await expect(leaf).toContainText("149 GB");
    // What is beyond the kept folders is said, and a use nobody could read is not zero.
    await expect(volume.getByTestId("disk-rest")).toContainText("7");
    await expect(volume.getByTestId("disk-rest")).toContainText("50 GB");
    await expect(volume.locator('[data-testid="disk-use"][data-use="messages"]')).not.toContainText("0 B");
    await expect(panel.getByTestId("disk-grown")).toContainText("e2e-disk-project");
    await expect(panel.getByTestId("disk-grown")).toContainText("+25 GB");
    await page.screenshot({ path: testInfo.outputPath("2-node.png") });
  });
});
