/**
 * The notice preferences from the server to a real window: a type turned off
 * on the Mac draws no banner and still lights the chat, the sound chosen is the
 * one played, and a test notice is drawn by the window and answered by it.
 * The banner is the fake OS one of `helpers/attention.ts`.
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { installSlowTurnCli } from "./helpers/fake-claude-cli";
import { bannerLog, expectAttention, recordAttentionFrames, runChatTurn, stubBannersAndWindow } from "./helpers/attention";

hermetic(test);

const AS_BEFORE = { mac: true, phone: true, sound: { on: true, id: "classic", volume: 50, repeat: 1, quietHours: null } };

async function choose(request: APIRequestContext, type: string, patch: Record<string, unknown>): Promise<void> {
  const res = await request.put(`${E2E_BASE}/api/notifications/preferences/${type}`, { headers: INTERFACE, data: patch });
  expect(res.ok(), `the preference was refused: ${res.status()}`).toBe(true);
}

/** What tells the server the interface from an agent. */
const INTERFACE = { "X-Topics-Action-Origin": "interface" };

/** Counts the tones the page starts. */
async function countTones(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript(() => {
    const w = window as unknown as { __tones: number };
    w.__tones = 0;
    const { start } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function (...args) { w.__tones++; start.apply(this, args); };
  });
  return () => page.evaluate(() => (window as unknown as { __tones: number }).__tones);
}

async function openApp(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForSelector('[aria-label="Topics sidebar"]', { state: "visible", timeout: 15_000 });
}

test.describe("where a notice goes", () => {
  test.describe.configure({ timeout: 90_000 });
  let removeCli: (() => void) | null = null;
  test.beforeAll(() => { removeCli = installSlowTurnCli(); });
  test.afterAll(() => { removeCli?.(); removeCli = null; });
  test.afterEach(async ({ request }) => {
    for (const type of ["decide", "finished"]) await choose(request, type, AS_BEFORE);
  });

  test("«finished» off on the Mac: no banner, no tone, the chat is lit all the same; back on, the banner comes with the sound chosen", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "NOTIF-ROUTE-02" });
    const quiet = await createTopic(request, "Menu della settimana", { provider: "claude-code" });
    const heard = await createTopic(request, "Foto dei piatti", { provider: "claude-code" });
    try {
      await resetPaneStore(request, [quiet.id, heard.id]);
      await stubBannersAndWindow(page);
      const tones = await countTones(page);
      const frames = recordAttentionFrames(page);
      await openApp(page);
      await expect.poll(() => frames.inits(), { timeout: 15_000 }).toBeGreaterThan(0);

      const agent = await request.put(`${E2E_BASE}/api/notifications/preferences/finished`, { data: { mac: false } });
      expect(agent.status(), "a request that is not the person's changed the notices").toBe(403);
      await choose(request, "finished", { mac: false });
      await runChatTurn(request, quiet.id, "finish please");
      await expectAttention(frames, `topic:${quiet.id}`, { state: "finished", lit: true }, "the chat did not light");
      expect(frames.announces()).toContain(`topic:${quiet.id}`);

      await choose(request, "finished", { mac: true, sound: { id: "beacon", repeat: 2 } });
      await runChatTurn(request, heard.id, "finish please");
      await expect.poll(() => bannerLog(page), { timeout: 15_000 }).toHaveLength(1);
      // The second chat's banner is there, so the first one's had its time.
      expect((await bannerLog(page))[0].title).toBe("Foto dei piatti");
      await expect.poll(tones).toBe(2);
    } finally {
      await deleteTopic(request, quiet.id);
      await deleteTopic(request, heard.id);
    }
  });

  test("a test notice is drawn by the window, which says how it went, permission denied included", async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: "spec", description: "NOTIF-ROUTE-03" });
    const topic = await createTopic(request, "Menu della settimana", { provider: "claude-code" });
    const send = async () => {
      const res = await request.post(`${E2E_BASE}/api/notifications/test`, { headers: INTERFACE, data: { type: "decide" } });
      expect(res.status()).toBe(200);
      return ((await res.json()) as { channels: Record<string, string> }).channels;
    };
    try {
      await resetPaneStore(request, [topic.id]);
      await stubBannersAndWindow(page);
      const frames = recordAttentionFrames(page);
      await openApp(page);
      await expect.poll(() => frames.inits(), { timeout: 15_000 }).toBeGreaterThan(0);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: testInfo.outputPath("before-1440.jpg"), type: "jpeg", quality: 70 });

      expect(await send()).toMatchObject({ mac: "delivered", phone: "no_device", sound: "delivered" });
      expect(await bannerLog(page)).toHaveLength(1);
      for (const [width, height] of [[375, 812], [768, 1024], [1440, 900], [3440, 1440]] as const) {
        await page.setViewportSize({ width, height });
        await expect(page.getByTestId("fake-os-banner")).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath(`test-notice-${width}.jpg`), type: "jpeg", quality: 70 });
      }

      await page.evaluate(() => { (window as unknown as { Notification: { permission: string } }).Notification.permission = "denied"; });
      expect(await send()).toMatchObject({ mac: "denied" });
      expect(await bannerLog(page)).toHaveLength(1);
    } finally {
      await deleteTopic(request, topic.id);
    }
  });
});
