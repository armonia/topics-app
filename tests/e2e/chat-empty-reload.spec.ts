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
 * THE STYLESHEET ARRIVES LAST. WebKit runs the app without waiting for it, and
 * the field was measured with the browser's own padding: 4 px taller in the
 * first frame, put right by its width observer just before the paint. About 1
 * reload in 15; with the sheet held until the app is running, every one.
 */
test("the field has its size even when the stylesheet arrives after the app", async ({ page, request, browserName }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-RELOADEMPTY-01" });
  const chat = await newChat(request, "Garden plans", 12);
  try {
    await openChat(page, request, chat.id, false);
    await nextFrames(page, 40);
    let held = 0;
    await page.route(/\/assets\/index-[^/]*\.css/, async (route) => {
      held++;
      // Half a second past the app's own gate, well inside its wait for the
      // sheet. Chromium runs no script before the sheet: there, the time ends it.
      const running = page.waitForFunction(() => performance.getEntriesByName("topics:first-frame-gate").length > 0, null, { polling: 50, timeout: 20_000 })
        .then(() => new Promise((r) => setTimeout(r, 500)), () => {});
      await Promise.race([running, new Promise((r) => setTimeout(r, browserName === "webkit" ? 20_000 : 1_000))]);
      await route.continue().catch(() => {});
    });
    await expectStableReload(page, { field: SCREEN.field }, { watchMs: 6000 });
    expect(held, "the stylesheet was held").toBeGreaterThan(0);
  } finally {
    await deleteTopic(request, chat.id).catch(() => {});
  }
});

test("the app starts even when the stylesheet never arrives", async ({ page, request, browserName }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-RELOADEMPTY-01" });
  const chat = await newChat(request, "Garden plans", 12);
  try {
    await openChat(page, request, chat.id, false);
    let asked = 0;
    // Never answered in WebKit; Chromium would not even run the app, so there it fails.
    await page.route(/\/assets\/index-[^/]*\.css/, async (route) => { asked++; if (browserName !== "webkit") await route.abort(); });
    await page.reload({ waitUntil: "commit" });
    await expect(page.locator(SCREEN.field).first()).toBeAttached({ timeout: 15_000 });
    expect(asked, "the stylesheet was asked for").toBeGreaterThan(0);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await deleteTopic(request, chat.id).catch(() => {});
  }
});

/**
 * A LINK THAT COMES BACK BY ITSELF IS NOT NEWS. The first dial of the reload is
 * refused and the next one answers, about a second later.
 */
for (const [label, viewport] of Object.entries({ desktop: { width: 1440, height: 900 }, phone: { width: 375, height: 740 } })) {
  test(`a link back within two seconds of a reload shows no notice (${label})`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CONNECTION-PROGRESS-01" });
    await page.setViewportSize(viewport);
    let refuse = 0;
    const dials: number[] = [];
    await page.routeWebSocket(/\/ws(\?|$)/, (ws) => { dials.push(Date.now()); if (refuse > 0) { refuse--; ws.close(); } });
    const chat = await newChat(request, "Garden plans", 12);
    try {
      await openChat(page, request, chat.id, false);
      await nextFrames(page, 40);
      const notice = { field: SCREEN.field, notice: '[data-testid="ws-connection-status"]', alarm: '[data-testid="connection-status"][data-alarm]' };
      await armFrameProbe(page, notice);
      // A busy machine can take over two seconds to dial again, and then the
      // notice is right: the reload that counts is one whose link was quick.
      await expect(async () => {
        refuse = 1;
        dials.length = 0;
        await page.reload({ waitUntil: "commit" });
        await expect.poll(() => dials.length, { message: "refused once, then answered" }).toBeGreaterThanOrEqual(2);
        expect(dials[1]! - dials[0]!, "the link was back in time").toBeLessThan(1_700);
      }).toPass({ timeout: 60_000 });
      await nextFrames(page, 60);
      const timeline = await readTimeline(page, null);
      expect(presentSamples(timeline, "field").length).toBeGreaterThan(0);
      expect(presentSamples(timeline, "notice").length, "frames with the notice").toBe(0);
      expect(presentSamples(timeline, "alarm").length, "frames with the alarm dot").toBe(0);
    } finally {
      await deleteTopic(request, chat.id).catch(() => {});
    }
  });
}

/**
 * THE PHONE, WITH A SLOW LINK. «It moves the input down and then puts it back»:
 * the notice about the connection took its room UNDER the composer, so the field
 * went up by 69 px (half of it in an empty chat) when it came and down when it
 * left. The socket is refused here, then let through: the notice comes and goes.
 */
// Twice: a narrow window with a mouse, where the app hands over the caret (two
// rows, CHAT-FIELD-03), and a finger, where the empty field waits on one row.
for (const finger of [false, true]) test.describe(`reload on a phone while the link is down${finger ? ", with a finger" : ""}`, () => {
  const PHONE = { width: 375, height: 740 };
  test.use({ viewport: PHONE, hasTouch: finger, isMobile: finger });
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
        const timeline = await expectStableReload(page, { field: SCREEN.field }, { watchMs: 4500 });
        const notice = page.locator(`${BAND} [data-testid="ws-connection-status"]`);
        await expect(notice).toBeVisible();
        expect(new Set(presentSamples(timeline, "field").map((s) => s.y)).size, "one Y for the field in every frame").toBe(1);

        const field = (await page.locator(`${SCREEN.field}:visible`).boundingBox())!;
        const box = (await notice.boundingBox())!;
        if (rows) {
          expect(box.y + box.height, "over the field, never on it").toBeLessThanOrEqual(field.y + 0.5);
          const b = (await page.locator(last).last().boundingBox())!;
          expect(b.y + b.height, "the last line whole above the notice, with no gesture").toBeLessThanOrEqual(box.y + 0.5);
        } else {
          expect(box.y, "under the centred field").toBeGreaterThan(field.y + field.height);
        }

        refused = false; // The app tries again by itself.
        await expect(notice).toHaveCount(0, { timeout: 20_000 });
        await nextFrames(page, 20);
        expect((await page.locator(`${SCREEN.field}:visible`).boundingBox())!.y).toBe(field.y);
        if (rows) expect(Math.abs((await lastY()) - read), "the conversation is back where it was").toBeLessThanOrEqual(1);
      } finally {
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });
  }
});

/**
 * WHO READS THE END SEES THE LAST LINE, WHO READS FURTHER UP IS NOT MOVED. The
 * usage notice stays for hours: until the reader touched the screen it covered
 * the end of the last answer.
 */
for (const width of [375, 390]) {
  test.describe(`a notice over a chat being read (${width})`, () => {
    test.use({ viewport: { width, height: 740 } });
    const LAST = '[data-testid="virtuoso-item-list"] > :last-child';
    const BAND = '[data-testid="mobile-transport-band"]';
    const usage = (request: APIRequestContext, data: object) => request.post("/api/test/plan-usage", { data });
    const SHOWN = { fiveHour: { utilization: 55, resetsAtMs: Date.now() + 3 * 3_600_000 } };
    /** The three sizes the band takes: the card as it is, one line taller, and a second card on it. */
    const SIZES: Array<[string, (page: Page) => Promise<unknown>]> = [
      ["one card", async () => {}],
      ["a taller card", (page) => page.locator(`${BAND} > *`).first().evaluate((e) => { (e as HTMLElement).style.minHeight = `${e.getBoundingClientRect().height + 20}px`; })],
      ["two cards", (page) => page.locator(BAND).evaluate((e) => { const twin = e.firstElementChild!.cloneNode(true) as HTMLElement; twin.dataset.twin = ""; twin.style.minHeight = ""; e.append(twin); })],
    ];

    async function openPhone(page: Page, request: APIRequestContext, name: string) {
      await usage(request, { clear: true });
      const chat = await newChat(request, name, 40);
      await openChat(page, request, chat.id, false);
      await page.keyboard.press("Escape");
      const drawer = page.locator('[aria-label="Topics sidebar"][data-drawer="open"]');
      if (await drawer.count()) await drawer.locator('[role="treeitem"]').filter({ hasText: name }).first().click();
      await expect(drawer).toHaveCount(0);
      await expect(page.locator(BAND)).toHaveText("");
      await nextFrames(page, 40);
      return chat;
    }
    const boxOf = async (page: Page, sel: string) => (await page.locator(sel).last().boundingBox())!;

    test("the end stays in view above it, and the field where it is", async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-RELOADNOTICE-01" });
      const chat = await openPhone(page, request, "Moving house");
      try {
        const field = await boxOf(page, `${SCREEN.field}:visible`);
        const rest = await boxOf(page, LAST);
        const still = async (label: string) => {
          await nextFrames(page, 20);
          const last = await boxOf(page, LAST);
          expect(last.y + last.height, `${label}: the last line above the notice, with no gesture`).toBeLessThanOrEqual((await boxOf(page, BAND)).y + 0.5);
          expect((await boxOf(page, `${SCREEN.field}:visible`)).y, `${label}: the field`).toBe(field.y);
        };
        await usage(request, SHOWN);
        await expect(page.getByTestId("plan-usage-notice")).toBeVisible();
        for (const [label, grow] of SIZES) { await grow(page); await still(label); }

        await page.locator(`${BAND} [data-twin]`).evaluateAll((all) => all.forEach((e) => e.remove()));
        await usage(request, { clear: true });
        await expect(page.locator(BAND)).toHaveText("");
        await nextFrames(page, 20);
        expect(Math.abs((await boxOf(page, LAST)).y - rest.y), "the text is back").toBeLessThanOrEqual(1);
        expect((await boxOf(page, `${SCREEN.field}:visible`)).y).toBe(field.y);

        await usage(request, SHOWN);
        await expect(page.getByTestId("plan-usage-notice")).toBeVisible();
        await page.getByTestId("chat-message-input").fill("one more thing");
        await page.locator(AREA).getByRole("button", { name: /^(Invia|Send)/ }).first().click();
        await expect(page.locator('[data-testid="virtuoso-item-list"]').getByText("one more thing")).toBeVisible();
        await still("a new message");
      } finally {
        await usage(request, { clear: true });
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });

    test("further up nothing moves while it comes, grows and goes", async ({ page, request }) => {
      test.info().annotations.push({ type: "spec", description: "CHAT-RELOADNOTICE-01" });
      const chat = await openPhone(page, request, "Garden plans");
      try {
        const row = page.locator('[data-testid="virtuoso-item-list"]').getByText("row 26:", { exact: false });
        await page.locator("[data-virtuoso-scroller]:visible").first().hover();
        await expect.poll(async () => { await page.mouse.wheel(0, -150); await nextFrames(page, 15); return (await row.count()) ? (await row.boundingBox())!.y : -1; }).toBeGreaterThan(150);
        let y = -1;
        await expect.poll(async () => { const was = y; await nextFrames(page, 15); y = (await row.boundingBox())!.y; return y === was; }, { message: "the scroll is over" }).toBe(true);
        const same = async (label: string) => { await nextFrames(page, 20); expect(Math.abs((await row.boundingBox())!.y - y), label).toBeLessThanOrEqual(1); };
        await usage(request, SHOWN);
        await expect(page.getByTestId("plan-usage-notice")).toBeVisible();
        for (const [label, grow] of SIZES) { await grow(page); await same(label); }
        await page.locator(`${BAND} [data-twin]`).evaluateAll((all) => all.forEach((e) => e.remove()));
        await usage(request, { clear: true });
        await expect(page.locator(BAND)).toHaveText("");
        await same("gone");
      } finally {
        await usage(request, { clear: true });
        await deleteTopic(request, chat.id).catch(() => {});
      }
    });
  });
}
