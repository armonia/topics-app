/**
 * The command palette when a result is opened and while the query is typed
 * (CMD-01): what the first frame after Enter holds for a chat that has to
 * mount, and a card that keeps one size with the selection in view. The rest
 * of the palette is in command-palette.spec.ts.
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/command-palette.fixture";
import { createTopic, cleanupAll, resetPaneStore, unarchiveTopic, patchTopic } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { goToApp } from "./helpers";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

test.describe("Command Palette, opening and typing", () => {
  const TS = Date.now();
  const topicIds: string[] = [];
  const anchorIds: string[] = [];

  test.beforeAll(async ({ request }) => {
    const anchor = await createTopic(request, `E2E-PalAnchor-${TS}`);
    topicIds.push(anchor.id);
    anchorIds.push(anchor.id);
  });

  test.afterAll(async ({ request }) => {
    await cleanupAll(request, { topics: topicIds });
  });

  // One chat open: every other topic is one the palette has to mount.
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, anchorIds);
  });

  test("PALETTE-17: Enter on a chat that has to mount paints the palette away first, with the history already asked for", async ({
    commandPalettePage,
    page,
    request,
  }) => {
    test.info().annotations.push({ type: "spec", description: "CMD-01" });
    // CS-05 (client-speed audit 2026-09-30): the row's action opened the chat
    // inside the keydown, so the whole render of the new pane ran in the input
    // task (a 150-190 ms frame with the palette frozen on screen), and its
    // history request only left from the pane's mount effect, after that
    // render. A chat already mounted keeps opening in the input task: that
    // case is TABSWITCH-01 (tab-switch-instant.spec.ts).
    const name = `E2E-PalCold-${TS}`;
    const cold = await createTopic(request, name);
    topicIds.push(cold.id);
    const topics = ((await (await request.get(`${E2E_BASE}/api/topics`)).json()) as { topics: Record<string, { id: string; sessionKey: string }> }).topics;
    const sessionKey = Object.values(topics).find((x) => x.id === cold.id)!.sessionKey;
    for (let i = 0; i < 60; i++) {
      await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: i === 59 ? "PAL-COLD-END final line" : `Row ${i}. ${"Lorem ipsum dolor sit amet. ".repeat(6)}` });
    }
    await unarchiveTopic(request, cold.id);

    await page.addInitScript((target) => {
      const w = window as unknown as { __pal: Record<string, unknown> };
      w.__pal = {};
      const shell = () => !!document.querySelector(`[data-pane-shell="${CSS.escape(target.id)}"]`);
      const realFetch = window.fetch.bind(window);
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        // The highlighted row warms its chat's history (prefetch), so the read
        // may leave before Enter: counted from the moment the palette is open.
        const asking = w.__pal.enterAt !== undefined || !!document.querySelector('[data-testid="command-palette"]');
        if (asking && w.__pal.historyAt === undefined && decodeURIComponent(url).includes(`/history/${target.sessionKey}`)) {
          w.__pal.historyAt = performance.now();
          w.__pal.shellAtHistory = shell();
        }
        return realFetch(input, init);
      }) as typeof window.fetch;
      window.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || !document.querySelector('[data-testid="command-palette"]')) return;
        w.__pal.enterAt = performance.now();
        requestAnimationFrame(() => {
          w.__pal.frameAt = performance.now();
          w.__pal.shellAtFrame = shell();
          w.__pal.paletteAtFrame = !!document.querySelector('[data-testid="command-palette"]');
        });
      }, true);
    }, { id: cold.id, sessionKey });

    await goToApp(page);
    await commandPalettePage.search(name);
    await expect(commandPalettePage.overlay.locator('[data-kind="chat"]').filter({ hasText: name })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.locator(`[data-pane-shell="${cold.id}"] [data-testid="chat-message"]`).filter({ hasText: "PAL-COLD-END" })).toBeVisible({ timeout: 20_000 });

    const r = (await page.evaluate(() => (window as unknown as { __pal: Record<string, number | boolean> }).__pal)) as {
      enterAt: number; frameAt: number; historyAt?: number; shellAtFrame: boolean; shellAtHistory?: boolean; paletteAtFrame: boolean;
    };
    const ms = (t?: number) => (t === undefined ? "never" : `${Math.round(t - r.enterAt)}ms`);
    test.info().annotations.push({ type: "Enter to first frame / to history request", description: `${ms(r.frameAt)} / ${ms(r.historyAt)}` });
    expect(r.paletteAtFrame, "the palette is gone on the first frame after Enter").toBe(false);
    expect(r.shellAtFrame, `the first frame after Enter is not held by the chat's render (frame at ${ms(r.frameAt)})`).toBe(false);
    // It may be negative: the highlighted row asks for it ahead of Enter. What
    // holds is that it leaves before the pane renders, never from its mount.
    expect(r.historyAt, "the chat's history was asked for").toBeDefined();
    expect(r.shellAtHistory, `the history request leaves before the pane renders, not from its mount effect (at ${ms(r.historyAt)})`).toBe(false);
  });

  test("PALETTE-18: the palette keeps one size while typing, and the selected row stays in view", async ({
    commandPalettePage,
    page,
    request,
  }) => {
    test.info().annotations.push({ type: "spec", description: "CMD-01" });
    // The card was sized by its content up to 76vh: every keystroke that
    // changed the results resized it, and the footer and the rows under the
    // pointer jumped with it. A fixed box scrolls its results inside.
    const prefix = `E2E-PalBox-${TS}`;
    for (let i = 0; i < 24; i++) {
      const t = await createTopic(request, `${prefix}-${String(i).padStart(2, "0")}${i < 3 ? "x" : ""}`);
      topicIds.push(t.id);
    }
    await goToApp(page);
    await commandPalettePage.open();
    // The card: the dialog's second child, after the veil.
    const panel = commandPalettePage.overlay.locator(":scope > div").nth(1);
    const height = () => panel.evaluate((el) => new Promise<number>((res) => requestAnimationFrame(() => res(Math.round(el.getBoundingClientRect().height)))));
    const heights: Record<string, number> = { "": await height() };
    // Empty query, then more and more of the name: from the two empty-state
    // columns to 24 results, to 3, to 1, to none.
    for (const q of ["E2E-Pal", prefix, `${prefix}-0`, `${prefix}-00`, `${prefix}-00x`, `${prefix}-00xq`]) {
      await commandPalettePage.searchInput.fill(q);
      await expect(commandPalettePage.searchInput).toHaveValue(q);
      heights[q] = await height();
    }
    expect(new Set(Object.values(heights)).size, `one height for every query: ${JSON.stringify(heights)}`).toBe(1);

    // Down past the fold: the selected row follows into view.
    await commandPalettePage.searchInput.fill(prefix);
    const selected = commandPalettePage.overlay.locator('[role="option"][aria-selected="true"]');
    await expect(selected).toContainText(`${prefix}-`);
    const inView = () => selected.evaluate((el) => {
      let box: Element | null = el.parentElement;
      while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      const r = el.getBoundingClientRect();
      const b = (box ?? document.documentElement).getBoundingClientRect();
      return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
    });
    const selectedAt = () => commandPalettePage.overlay.getByRole("option").evaluateAll((els) => els.findIndex((el) => el.getAttribute("aria-selected") === "true"));
    for (let i = 0; i < 21; i++) await page.keyboard.press("ArrowDown");
    await expect.poll(selectedAt).toBe(21);
    expect(await inView(), "after 20 x ArrowDown the selected row is in view").toBe(true);

    // Back on the first row, the results scrolled down by the trackpad (the
    // pointer has not moved, so it takes no selection), then one keystroke:
    // the selection is the first row, and the first row is on screen.
    for (let i = 0; i < 21; i++) await page.keyboard.press("ArrowUp");
    await expect.poll(selectedAt).toBe(0);
    await commandPalettePage.overlay.getByTestId("new-tab-list").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    expect(await inView(), "scrolled down, the first row is out of view").toBe(false);
    await page.keyboard.type("-");
    await expect(commandPalettePage.searchInput).toHaveValue(`${prefix}-`);
    await expect.poll(selectedAt).toBe(0);
    await expect.poll(inView, { message: "after a keystroke the selected first row is in view" }).toBe(true);
  });

  test("PALETTE-20: a chat updated in the background does not send the message search again", async ({
    commandPalettePage,
    page,
    request,
  }) => {
    test.info().annotations.push({ type: "spec", description: "CMD-01" });
    // App handed the palette its open and close callbacks as inline arrows, and
    // the debounced message search depends on both: every App render (every
    // topic:updated, the end of a turn in any chat) sent the same query again
    // and flashed the Messages spinner under the results.
    const prefix = `E2E-PalSearch-${TS}`;
    const listed = await createTopic(request, `${prefix}-a`);
    topicIds.push(listed.id);
    const searches: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/api/search")) searches.push(r.url()); });
    await goToApp(page);
    await commandPalettePage.search(prefix);
    await expect.poll(() => searches.length, { message: "the typed query is searched once" }).toBeGreaterThan(0);
    await expect(commandPalettePage.overlay.getByRole("option", { name: new RegExp(`${prefix}-a`) })).toBeAttached();
    const before = searches.length;

    await patchTopic(request, listed.id, { name: `${prefix}-a-renamed` });
    await expect(commandPalettePage.overlay.getByRole("option", { name: new RegExp(`${prefix}-a-renamed`) })).toBeAttached();
    // An absence needs a window: the search leaves 300 ms after the effect runs,
    // so a request past that window is one the rename sent.
    const sentAgain = await page.waitForRequest((r) => r.url().includes("/api/search"), { timeout: 1_500 }).then(() => true, () => false);
    expect(sentAgain, `the rename sent the search again (${before} -> ${searches.length})`).toBe(false);
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("PALETTE-19: results scrolled by finger stay where they are when a chat is updated in the background", async ({
      commandPalettePage,
      page,
      request,
    }) => {
      test.info().annotations.push({ type: "spec", description: "CMD-01" });
      // A finger scroll sends no mouse event, so the selection stays on the
      // first row while the list goes down. Two things moved the list on every
      // topic:updated (the end of a turn in any chat, a rename, a new chat):
      // the selected row scrolled back into view on every change of the result
      // list, and the recency ranking moved the updated chat to the top, which
      // on Chromium (WebView2 on Windows) threw the list back to 0 and under ↵
      // put another chat on row 0. The rows now keep their order until the
      // query changes.
      const prefix = `E2E-PalTouch-${TS}`;
      const ids: string[] = [];
      for (let i = 0; i < 30; i++) {
        const t = await createTopic(request, `${prefix}-${String(i).padStart(2, "0")}`);
        topicIds.push(t.id);
        ids.push(t.id);
      }
      await goToApp(page);
      // The message search leaves 300 ms after the query and, while it runs, a
      // "Messages" heading with a spinner sits at the end of the list. It finds
      // nothing here, so its answer removes that heading: the list loses 28 px
      // and a list scrolled to its end is clamped up by as much, with no rename
      // involved. On a loaded runner that answer landed between the read of the
      // bottom and the read after the rename (841 -> 813, every retry). The
      // search has to be over before the finger scroll is taken.
      const searched = page.waitForResponse((r) => r.url().includes("/api/search") && r.request().postDataJSON()?.query === prefix);
      await commandPalettePage.search(prefix);
      await expect(commandPalettePage.overlay.getByRole("option", { name: new RegExp(`${prefix}-00`) })).toBeAttached();
      await searched;
      await expect(commandPalettePage.overlay.locator("[data-spinner]"), "the message search is over").toHaveCount(0);
      // A phone marks no row as selected (MOBILE-CHROME-13): the row a tap or ↵
      // would reach first is the one at index 0, so that is the anchor read.
      const first = commandPalettePage.overlay.getByRole("option").first();
      await expect(first).toBeAttached();
      const chosen = (await first.textContent()) ?? "";
      // The phone's list is one scroller holding both columns.
      const list = commandPalettePage.overlay.getByTestId("new-tab-list");
      const bottom = await list.evaluate((el) => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
      expect(bottom, "the results are long enough to scroll").toBeGreaterThan(200);
      // What moved the list, if it moves: the scrolls and the list's DOM changes, in order.
      await list.evaluate((el) => {
        const w = window as unknown as { __palTrail: string[] };
        w.__palTrail = [];
        const t0 = performance.now();
        const at = () => `+${Math.round(performance.now() - t0)}`;
        el.addEventListener("scroll", () => w.__palTrail.push(`${at()}:${Math.round(el.scrollTop)}/${el.scrollHeight}/${el.clientHeight}`));
        new MutationObserver((ms) => {
          let added = 0, removed = 0;
          for (const m of ms) { added += m.addedNodes.length; removed += m.removedNodes.length; }
          w.__palTrail.push(`${at()}:dom(+${added} -${removed} top=${Math.round(el.scrollTop)})`);
        }).observe(el, { childList: true, subtree: true });
      });

      // One of the listed chats is renamed elsewhere: the rename reaching the
      // list is the sync point, the scroll position and the selected row are what is read.
      const renamed = `${prefix}-05-renamed`;
      await patchTopic(request, ids[5], { name: renamed });
      await expect(commandPalettePage.overlay.getByRole("option", { name: new RegExp(renamed) })).toBeAttached();
      expect(await first.textContent(), "row 0 still holds the same chat").toBe(chosen);
      const after = await list.evaluate((el) => new Promise<number>((res) => requestAnimationFrame(() => res(el.scrollTop))));
      const trail = await page.evaluate(() => ((window as unknown as { __palTrail?: string[] }).__palTrail ?? []).join(" "));
      expect(after, `the list stays where the finger left it (${bottom} -> ${after}) [${trail}]`).toBeGreaterThanOrEqual(bottom - 2);
    });
  });
});

/** A key pressed by someone faster than the app: the moment the column is drawn, before anything else runs. */
test("PALETTE-24: ⌘K pressed at the first drawing of the column opens the field", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CMD-01" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const drawn = new MutationObserver(() => {
      if (!document.querySelector('[aria-label="Topics sidebar"]')) return;
      drawn.disconnect();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
    });
    drawn.observe(document, { childList: true, subtree: true });
  });
  await goToApp(page);
  await expect(page.getByTestId("command-palette").getByTestId("browser-new-tab-input")).toBeFocused({ timeout: 15_000 });
});

test("PALETTE-25: ⌘K pressed again while the field is on its way leaves it open, and once in view closes it", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CMD-01" });
  await page.route(/\/assets\/(FieldOver|NewTabPage)-[^/]*\.js(\?.*)?$/, async (route) => {
    await new Promise((done) => setTimeout(done, 3_000));
    await route.continue();
  });
  await goToApp(page);
  const field = page.getByTestId("command-palette");
  await page.keyboard.press("Meta+k");
  await page.evaluate(() => new Promise((done) => setTimeout(done, 500)));
  await expect(field, "the field is still on its way").toHaveCount(0);
  await page.keyboard.press("Meta+k");
  await expect(field.getByTestId("browser-new-tab-input")).toBeFocused({ timeout: 15_000 });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.keyboard.press("Meta+k");
  await expect(field, "in view, the key closes it").toHaveCount(0);
});
