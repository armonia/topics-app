import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, unarchiveTopic } from "./helpers/api-fixtures";
import { armFrameProbe, nextFrames, presentSamples, readTimeline } from "./helpers/frame-probe";
import { seedMessage } from "./helpers/seed-messages";
import { expectStableReload } from "./helpers/stable-reload";
import { hermetic } from "./fixtures/hermetic";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);

/**
 * RELOADING AN EMPTY CHAT MOVES NOTHING.
 *
 * The owner (23/12): "if I refresh on an empty chat it moves the input down and
 * then puts it back [...] it does not even need the server". The composer
 * waited for the history to say the chat was empty; the device already knew.
 * The history is held for two seconds, so whatever waits for it shows.
 *
 * @covers CHAT-RELOADEMPTY-01
 */
test.use({ video: VIDEO_ON, contextOptions: { reducedMotion: "no-preference" } });
test.describe.configure({ timeout: 90_000 });

const AREA = '[data-testid="chat-input-area"]';
const SCREEN = {
  field: `${AREA} [data-testid="composer-card"]`,
  greeting: '[data-testid="chat-empty-state"]',
  starter: '[data-testid="chat-empty-state"] button',
};

async function newChat(request: APIRequestContext, name: string, rows: number) {
  const { id } = await createTopic(request, name);
  const full = await (await request.get(`/api/topics/${id}`)).json();
  const sessionKey = (full.sessionKey ?? full.topic?.sessionKey) as string;
  for (let i = 0; i < rows; i++) await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: `row ${i}: a line of the conversation` });
  await unarchiveTopic(request, id);
  return { id, sessionKey };
}

async function openChat(page: Page, request: APIRequestContext, id: string, centered: boolean) {
  await resetPaneStore(request, [id]);
  await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
  await page.evaluate((v) => localStorage.setItem("pane-store-focused-id", v), id);
  const read = page.waitForResponse((r) => r.url().includes("/history/"));
  await goToApp(page);
  await read;
  await expect(page.locator(`${AREA}:visible`)).toHaveAttribute("data-composer-centered", String(centered));
}

const slowHistory = (page: Page) => page.route("**/history/**", async (route) => {
  await new Promise((r) => setTimeout(r, 2000));
  await route.continue().catch(() => {});
});

test.describe("reload of an open chat", () => {
  const created: string[] = [];
  test.afterAll(async ({ request }) => { for (const id of created) await deleteTopic(request, id).catch(() => {}); });

  test("an empty chat is whole and still from its first frame, before the server answers", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-RELOADEMPTY-01" });
    const chat = await newChat(request, "Weekend trip ideas", 0);
    created.push(chat.id);
    await openChat(page, request, chat.id, true);
    // At rest before the reload, or the comparison would be with a moving page.
    await nextFrames(page, 40);
    await slowHistory(page);
    const timeline = await expectStableReload(page, SCREEN, { watchMs: 3500 });
    expect(new Set(presentSamples(timeline, "field").map((s) => s.y)).size, "one Y for the field in every frame").toBe(1);
  });

  test("a chat with messages never passes through the centre", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-RELOADEMPTY-01" });
    const chat = await newChat(request, "Kitchen renovation", 12);
    created.push(chat.id);
    await openChat(page, request, chat.id, false);
    await expect(page.locator("[data-testid=chat-message]:visible").filter({ hasText: "row 11:" })).toBeVisible();
    await nextFrames(page, 40);
    await slowHistory(page);
    const timeline = await expectStableReload(page, { field: SCREEN.field }, { watchMs: 3500 });
    expect(timeline.frames.length).toBeGreaterThan(20);
    await expect(page.locator(SCREEN.greeting)).toHaveCount(0);
  });

  test("messages that arrived elsewhere bring the field down once, without a bounce", async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-RELOADEMPTY-01" });
    const chat = await newChat(request, "Garden plan", 0);
    created.push(chat.id);
    await openChat(page, request, chat.id, true);
    // The rows land while the history is being asked: nothing told this device
    // about them, its previews included.
    let leaving = false;
    let seeded: Promise<void> | null = null;
    await page.route("**/history/**", async (route) => {
      if (!leaving) return route.continue();
      seeded ??= (async () => {
        for (let i = 0; i < 12; i++) await seedMessage(request, { sessionKey: chat.sessionKey, role: i % 2 ? "assistant" : "user", content: `late row ${i}` });
        await new Promise((r) => setTimeout(r, 1500));
      })();
      await seeded;
      await route.continue().catch(() => {});
    });
    await armFrameProbe(page, { ...SCREEN, last: '[data-testid="chat-message"]:last-of-type', skeleton: '[data-testid="chat-skeleton"]' });
    leaving = true;
    await page.reload({ waitUntil: "commit" });
    await expect(page.locator("[data-testid=chat-message]:visible").filter({ hasText: "late row 11" })).toBeInViewport({ timeout: 20_000 });
    await nextFrames(page, 60);
    const timeline = await readTimeline(page, null);
    const ys = presentSamples(timeline, "field").map((s) => s.y);
    await testInfo.attach("field-y.json", { body: JSON.stringify(ys) });
    const climbs = ys.filter((y, i) => i > 0 && y < ys[i - 1]! - 0.5);
    expect(climbs, "the field only ever goes down").toEqual([]);
    expect(ys[ys.length - 1]! - ys[0]!, "from the centre to the bottom").toBeGreaterThan(100);
    expect(presentSamples(timeline, "skeleton").length, "no skeleton between the empty chat and its rows").toBe(0);
    await expect(page.locator("[data-testid=chat-message]:visible").filter({ hasText: "late row 11" })).toBeInViewport();
  });
});

/**
 * THE PHONE, WITH A SLOW LINK. «It moves the input down and then puts it back»:
 * the notice about the connection took its room UNDER the composer, so the field
 * went up by 69 px (half of it in an empty chat) when it came and down when it
 * left. The socket is refused here, then let through: the notice comes and goes.
 */
test.describe("reload on a phone while the link is down", () => {
  const PHONE = { width: 375, height: 740 };
  test.use({ viewport: PHONE });
  const BAND = '[data-testid="mobile-transport-band"]';

  for (const [label, rows] of [["an empty chat", 0], ["a chat with messages", 12]] as const) {
    test(`${label}: the field stays where it is while the notice comes and goes`, async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-RELOADNOTICE-01" });
      let refused = false;
      // Open means open and silent: what is on trial is the notice, and no engine has to reach a real socket.
      await page.routeWebSocket(/\/ws(\?|$)/, (ws) => { if (refused) ws.close(); });
      // The home indicator's band, which no headless engine has.
      await page.addInitScript(() => {
        const put = () => document.documentElement?.style.setProperty("--sab", "34px");
        put();
        new MutationObserver(put).observe(document, { childList: true });
      });
      const chat = await newChat(request, rows ? "Moving house" : "Birthday dinner", rows);
      try {
        await openChat(page, request, chat.id, rows === 0);
        // The phone may start on the list: the chat is brought in front of it.
        await page.keyboard.press("Escape");
        const drawer = page.locator('[aria-label="Topics sidebar"][data-drawer="open"]');
        if (await drawer.count()) await drawer.locator('[role="treeitem"]').filter({ hasText: rows ? "Moving house" : "Birthday dinner" }).first().click();
        await expect(drawer).toHaveCount(0);
        await expect(page.locator(BAND)).toHaveText("");
        await nextFrames(page, 40);
        const last = '[data-testid="virtuoso-item-list"] > :last-child';
        const lastY = async () => (await page.locator(last).last().boundingBox())?.y ?? 0;
        const read = rows ? await lastY() : 0;

        refused = true;
        const timeline = await expectStableReload(page, { field: SCREEN.field }, { watchMs: 2500 });
        const notice = page.locator(`${BAND} [data-testid="ws-connection-status"]`);
        await expect(notice).toBeVisible();
        expect(new Set(presentSamples(timeline, "field").map((s) => s.y)).size, "one Y for the field in every frame").toBe(1);

        const field = (await page.locator(`${SCREEN.field}:visible`).boundingBox())!;
        const box = (await notice.boundingBox())!;
        if (rows) {
          expect(box.y + box.height, "over the field, never on it").toBeLessThanOrEqual(field.y + 0.5);
          expect(Math.abs((await lastY()) - read), "the conversation is not moved either").toBeLessThanOrEqual(1);
          // What the notice covers can still be read: the end scrolls above it.
          await page.locator("[data-virtuoso-scroller]:visible").first().hover();
          await expect.poll(async () => {
            await page.mouse.wheel(0, 400);
            const b = (await page.locator(last).last().boundingBox())!;
            return b.y + b.height;
          }, { message: "the last line, above the notice" }).toBeLessThanOrEqual(box.y);
        } else {
          expect(box.y, "under the centred field").toBeGreaterThan(field.y + field.height);
        }

        refused = false; // The app tries again by itself.
        await expect(notice).toHaveCount(0, { timeout: 20_000 });
        await nextFrames(page, 20);
        expect((await page.locator(`${SCREEN.field}:visible`).boundingBox())!.y).toBe(field.y);
      } finally {
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });
  }
});
