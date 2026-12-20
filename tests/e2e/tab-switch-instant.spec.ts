/**
 * A TAB SWITCH IS INSTANT (TABSWITCH-01).
 *
 * WHAT IT PINS. The owner's ask: switching tab must be instant. Two contracts,
 * one per kind of pane the switch lands on:
 *
 *  - RESIDENT (mounted, hidden behind another tab): its final content is on the
 *    FIRST frame after the input, with no spinner or skeleton in between, the
 *    same shell node (nothing remounted), no request for its data, no jump
 *    after that frame, a bounded number of React commits, and no history row
 *    replaying the entrance meant for a message that just arrived. Same bar for
 *    a click on the tab, Ctrl+Tab, the sidebar row and the command palette.
 *  - NON-RESIDENT (a chat in another group, which the switch mounts): the first
 *    frame already holds the skeleton or the content, never an empty pane; no
 *    empty frame between the skeleton and the content; no jump once the content
 *    is there; no entrance replay.
 *
 * WHY THE BUDGETS ARE FRAME COUNTS AND NOT MILLISECONDS. The suite runs on
 * machines under load, where a frame can take 60 ms: "within 100 ms" would be
 * red for the machine, not for the app. "On the first frame after the input"
 * holds on any machine, and so do remount, request and commit counts.
 *
 * What it caught on the base (tab-switch audit 2026-09-29): every return to a
 * chat kept alive behind another tab painted the list 107 px too low on its
 * first frame and then jumped (the hidden pane had stored its 0x0 box as the
 * composer's height), and history rows replayed the entrance animation.
 */
import { expect, test, type Locator, type Page, type APIRequestContext } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTerminalSession, createTopic, deleteTerminalSession, seedPaneStore, unarchiveTopic } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { beginGesture, endGesture, installProbe, settlePanes } from "./helpers/react-commit-probe";

hermetic(test);
test.use({ viewport: { width: 1280, height: 800 } });

/**
 * A real agent thread: far more than the first history page (40), so the rest
 * is merged while the pane is hidden, with tool rows measured late. At 120 rows
 * neither defect below showed; at 2000 both did (tab-switch audit).
 */
const LONG_COUNT = 2000;
const SHORT_COUNT = 30;
/** Frames watched after the content lands, to catch a late jump or a regression. */
const TAIL_FRAMES = 12;
/**
 * Component renders inside the panes a resident switch may cost. This is the
 * WORK the switch does, and it is exactly reproducible: 20 repetitions of
 * TABSWITCH-03 on a Linux runner, idle and with eight busy cores, read 1267
 * every single time, with a byte-identical frame trace.
 *
 * It replaces a cap on the number of React COMMITS, which measured the same
 * work but not the app: concurrent React splits a fixed amount of work into as
 * many commits as the frame deadlines it meets allow, so the count rose with
 * machine load while nothing about the switch changed. The same 20 repetitions
 * read 13, 14 and 15 commits for those identical 1267 renders, against a cap of
 * 14, which is why one run in twenty was red on the CI runners and none on an
 * idle Mac (card a4689430). Raising the cap would have moved the edge, not
 * removed it: the quantity has to be one the scheduler does not choose.
 *
 * Measured per gesture: 845-868 for a resident chat, 856 for a chat whose turn
 * ran hidden, 660 for its long reply. The cap leaves room for a row or two more
 * and nothing like a rebuild, which the remount and request assertions below
 * catch on their own anyway.
 */
const RESIDENT_RENDER_CAP = 1000;
/**
 * The same budget for TABSWITCH-03, whose chat merges 1960 rows above the one
 * being read: 1267 renders measured, 20 times out of 20.
 */
const MERGED_RENDER_CAP = 1400;

/**
 * Skeleton frames of a chat mounted again after a group switch, from the sizes
 * it measured before (listStateCache): 6-8 measured, 14 without them. A frame
 * count, not a time: the steps are Virtuoso's viewport measure, its render, and
 * the curtain's two still frames, which load does not add to.
 */
const REMOUNT_SKELETON_CAP = 10;

const tab = (paneId: string) => `[data-testid="panel-tab-bar"] [data-pane-id="${paneId}"]`;

interface FrameReport {
  /** One letter per frame: C content, S skeleton or spinner, . neither. */
  seq: string;
  firstContent: number | null;
  /** Input event timestamp to the read of the first frame holding the content, in ms. */
  firstContentMs: number | null;
  jumpPx: number;
  /** The same movement, unrounded: sub-pixel settles show here and not above. */
  rawJumpPx: number;
  entrances: number;
  sameShell: boolean;
  skeletonBox: { top: number; bottom: number } | null;
  trace: string[];
}

/** The per-frame meter, armed before the input and started by it (capture phase). */
async function installMeter(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const SPIN = '[data-testid="chat-skeleton"], [data-testid="terminal-skeleton"], [data-spinner]';
    const shown = (el: Element): boolean => {
      for (let n: Element | null = el; n; n = n.parentElement) {
        if (n.getAttribute("data-pane-visible") === "0") return false;
        const st = (n as HTMLElement).style;
        if (st && (st.display === "none" || st.visibility === "hidden")) return false;
      }
      return true;
    };
    /** `content`: where the needle is looked for; a chat's rows unless given. */
    type Cfg = { key: string; needle: string; content?: string; trigger: string; triggerKey?: string };
    const w = window as unknown as Record<string, unknown>;
    w.__tabSwitchArm = (cfg: Cfg) => {
      const escapedKey = CSS.escape(cfg.key);
      const shellBefore = document.querySelector(`[data-pane-shell="${escapedKey}"]`);
      const out = {
        done: false,
        seq: "",
        firstContent: null as number | null,
        firstContentMs: null as number | null,
        jumpPx: 0,
        rawJumpPx: 0,
        entrances: 0,
        sameShell: false,
        skeletonBox: null as { top: number; bottom: number } | null,
        trace: [] as string[],
      };
      w.__tabSwitchOut = out;
      let firstTop: number | null = null;
      let firstRawTop: number | null = null;
      let inputAt = 0;
      /** Reads one frame; true once enough frames have been read. */
      const sample = (frame: number): boolean => {
        const shell = document.querySelector(`[data-pane-shell="${escapedKey}"]`);
        let content: Element | null = null;
        let spin = false;
        if (shell) {
          for (const m of Array.from(shell.querySelectorAll(cfg.content ?? '[data-testid="chat-message"]'))) {
            if ((m.textContent ?? "").includes(cfg.needle) && shown(m)) content = m;
          }
          for (const s of Array.from(shell.querySelectorAll(SPIN))) {
            if (!shown(s)) continue;
            spin = true;
            if (!out.skeletonBox && s.getAttribute("data-testid") === "chat-skeleton") {
              const r = s.getBoundingClientRect();
              out.skeletonBox = { top: Math.round(r.top), bottom: Math.round(r.bottom) };
            }
          }
          // A running entrance on a row of this pane: history replaying the
          // animation of a message that just arrived.
          for (const a of document.getAnimations()) {
            const t = (a.effect as KeyframeEffect | null)?.target;
            if (a.playState === "running" && (a as CSSAnimation).animationName === "messageSlideIn" && t && shell.contains(t)) out.entrances += 1;
          }
        }
        const ok = !!content && !spin;
        out.seq += ok ? "C" : spin ? "S" : ".";
        if (ok && out.firstContent === null) {
          out.firstContent = frame;
          out.firstContentMs = Math.round(performance.now() - inputAt);
        }
        if (ok) {
          const rawTop = content!.getBoundingClientRect().top;
          const top = Math.round(rawTop);
          if (firstTop === null) firstTop = top;
          else out.jumpPx = Math.max(out.jumpPx, Math.abs(top - firstTop));
          if (firstRawTop === null) firstRawTop = rawTop;
          else out.rawJumpPx = Math.max(out.rawJumpPx, Math.abs(rawTop - firstRawTop));
        }
        if (out.trace.length < 30) {
          const items = shell?.querySelector('[data-testid="virtuoso-item-list"]');
          const scroller = shell?.querySelector('[data-testid="chat-message-list"]') as HTMLElement | null;
          const geometry = scroller ? ` st=${scroller.scrollTop.toFixed(1)}/${scroller.scrollHeight}/${scroller.clientHeight}` : "";
          out.trace.push(`${frame}${out.seq.slice(-1)}:it=${items ? items.childElementCount : -1}${content ? `@${content.getBoundingClientRect().top.toFixed(1)}` : ""}${geometry}`);
        }
        const enough = out.firstContent !== null ? frame >= out.firstContent + (w.__tabSwitchTail as number) : frame >= 180;
        if (enough) out.sameShell = !!shellBefore && shellBefore === document.querySelector(`[data-pane-shell="${escapedKey}"]`);
        return enough;
      };
      // WHEN A FRAME IS READ: after its layout, not in its rAF callback. A pane
      // shown again is placed by its own ResizeObserver, which runs between the
      // layout and the paint of that frame; a rAF callback runs before both, so
      // it read the DOM of the frame BEFORE any of that, and could not tell a
      // pane that paints the right rows from one that paints the wrong rows and
      // fixes them a frame later (TABSWITCH-03). The meter's own observer is
      // created after the app's and so runs after them in the same rendering
      // update: it reads what is about to be painted. It watches a 1 px
      // sentinel whose width changes in every rAF, so it fires on every frame;
      // a frame it misses is read at the next rAF, as before.
      const sentinel = document.createElement("div");
      sentinel.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
      document.body.appendChild(sentinel);
      let pending = 0;
      let finished = false;
      const finish = () => {
        finished = true;
        observer.disconnect();
        sentinel.remove();
        out.done = true;
      };
      const readPending = () => {
        const frame = pending;
        pending = 0;
        if (frame && sample(frame)) finish();
      };
      let observer = new ResizeObserver(() => {
        if (!finished) readPending();
      });
      observer.observe(sentinel);
      const tick = (frame: number) => {
        if (finished) return;
        readPending();
        if (finished) return;
        // Created again in the first frame after the input: the app may create
        // an observer of its own while it handles that input (the return pin's,
        // useHiddenTurnReturn), and observers run in the order they were created.
        // The meter's must stay the last one, as in helpers/fold-probe.ts.
        if (frame === 1) {
          observer.disconnect();
          observer = new ResizeObserver(() => {
            if (!finished) readPending();
          });
          observer.observe(sentinel);
        }
        pending = frame;
        sentinel.style.width = `${(frame % 2) + 1}px`;
        requestAnimationFrame(() => tick(frame + 1));
      };
      const onTrigger = (e: Event) => {
        if (cfg.triggerKey && (e as KeyboardEvent).key !== cfg.triggerKey) return;
        window.removeEventListener(cfg.trigger, onTrigger, true);
        inputAt = e.timeStamp;
        requestAnimationFrame(() => tick(1));
      };
      window.addEventListener(cfg.trigger, onTrigger, true);
    };
  });
}

interface Switch {
  report: FrameReport;
  commits: number;
  /** Component renders inside the panes: the WORK, which the scheduler does not move. */
  paneRenders: number;
  reactRemounts: string[];
  domRemounts: string[];
  requests: string[];
}

/**
 * One measured switch: settle, arm the meter, act, wait for the meter. Requests
 * are the ones that name the target's data (its history, its topic): a status
 * poll that happens to fire inside the window is not the switch's.
 */
async function measureSwitch(
  page: Page,
  target: { key: string; needle: string; content?: string; topicId: string; sessionKey: string },
  trigger: { event: string; key?: string },
  act: () => Promise<void>,
): Promise<Switch> {
  await settlePanes(page);
  const marks = await beginGesture(page);
  await page.evaluate(
    ([cfg, tail]) => {
      const w = window as unknown as { __tabSwitchArm: (c: unknown) => void; __tabSwitchTail: number };
      w.__tabSwitchTail = tail as number;
      w.__tabSwitchArm(cfg);
    },
    [{ key: target.key, needle: target.needle, content: target.content, trigger: trigger.event, triggerKey: trigger.key }, TAIL_FRAMES] as const,
  );
  const requests: string[] = [];
  const onRequest = (r: { url: () => string; method: () => string }) => {
    const u = decodeURIComponent(r.url());
    if (u.includes(target.topicId) || u.includes(target.sessionKey)) requests.push(`${r.method()} ${new URL(r.url()).pathname}`);
  };
  page.on("request", onRequest);
  await act();
  await page.waitForFunction(() => (window as unknown as { __tabSwitchOut?: { done: boolean } }).__tabSwitchOut?.done === true, null, { timeout: 30_000 });
  page.off("request", onRequest);
  const report = (await page.evaluate(() => (window as unknown as { __tabSwitchOut: FrameReport }).__tabSwitchOut)) as FrameReport;
  const g = await endGesture(page, marks);
  return { report, commits: g.commits, paneRenders: g.paneRenders, reactRemounts: g.reactRemounts, domRemounts: g.domRemounts, requests };
}

async function seedChat(request: APIRequestContext, name: string, count: number, endMarker: string, withTools = false) {
  const t = await createTopic(request, name);
  const res = await request.get(`${E2E_BASE}/api/topics`);
  const topics = ((await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> }).topics;
  const sessionKey = Object.values(topics).find((x) => x.id === t.id)!.sessionKey;
  for (let i = 0; i < count; i++) {
    const last = i === count - 1;
    await seedMessage(request, {
      sessionKey,
      role: i % 2 === 1 ? "assistant" : "user",
      // Some rows tall, some short: a list whose geometry has to be measured.
      content: last ? `${endMarker} final line` : `Row ${i}. ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(i % 5 === 0 ? 8 : 2)}`,
      // Tool rows too, as in a real agent thread: they are measured late.
      toolCalls:
        withTools && i % 2 === 1 && !last
          ? [
              { id: `tc-${i}-a`, name: "Bash", args: { command: `ls -la /tmp/${i}` }, status: "success", result: `total ${i}\nfile-${i}.txt` },
              { id: `tc-${i}-b`, name: "Read", args: { file_path: `/tmp/f${i}.ts` }, status: "success", result: `export const x${i} = ${i};` },
            ]
          : undefined,
    });
  }
  await unarchiveTopic(request, t.id);
  return { topicId: t.id, sessionKey };
}

/**
 * Holds the rows before a chat's first page until `release()`: then they are
 * merged once the chat has been seen and hidden again, which is the case under
 * test. Unheld, the merge can land before the first look (the pane is mounted
 * behind the focused one at boot), and there is nothing to see.
 */
async function holdOlderPages(page: Page, sessionKey: string): Promise<() => void> {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/history/${encodeURIComponent(sessionKey)}*`, async (route) => {
    let body: { before?: string } = {};
    try {
      body = JSON.parse(route.request().postData() || "{}") as { before?: string };
    } catch {
      // No body: the tail request.
    }
    if (body.before) await released;
    await route.continue();
  });
  return release;
}

/** The first message whose bottom is below the top of the list, and how far its top is from it. */
async function topRow(list: Locator): Promise<{ text: string; offset: number }> {
  return list.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    for (const m of Array.from(el.querySelectorAll('[data-testid="chat-message"]'))) {
      const r = m.getBoundingClientRect();
      if (r.bottom > top + 2) return { text: ((m.textContent ?? "").match(/Row \d+\. /) ?? [""])[0], offset: r.top - top };
    }
    return { text: "", offset: 0 };
  });
}

/**
 * Two chats as tabs, the long one read to the bottom and left behind the other;
 * a whole turn of it (start, the chunks, end) arrives while it is hidden, so
 * every pin the turn asks for lands on a scroller with no box; then a click
 * back to it, measured.
 */
async function switchBackAfterHiddenTurn(page: Page, request: APIRequestContext, chunks: string[], needle: string): Promise<Switch> {
  const long = await seedChat(request, "TSI turn chat", LONG_COUNT, "TURN-END", true);
  const short = await seedChat(request, "TSI quiet chat", SHORT_COUNT, "QUIET-END");
  const openedAt = Date.now();
  await seedPaneStore(request, () => ({
    panes: {
      [long.topicId]: { id: long.topicId, type: "chat", title: "", topicId: long.topicId, openedAt },
      [short.topicId]: { id: short.topicId, type: "chat", title: "", topicId: short.topicId, openedAt },
    },
    groups: { "group:default": { id: "group:default", paneIds: [long.topicId, short.topicId], splitRatio: 1, splitAxis: "horizontal" } },
    projects: {},
    groupOrder: ["group:default"],
    closedStack: [],
  }));
  const ws = await interceptWebSocket(page);
  await installProbe(page);
  await installMeter(page);
  await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
  await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), short.topicId);
  await goToApp(page);
  const longShell = page.locator(`[data-pane-shell="${long.topicId}"]`);
  const shortRow = page.locator(`[data-pane-shell="${short.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "QUIET-END" });
  const longRow = longShell.locator('[data-testid="chat-message"]').filter({ hasText: "TURN-END" });
  await page.locator(tab(short.topicId)).first().click();
  await expect(shortRow).toBeVisible({ timeout: 20_000 });
  // Read to the bottom once, then away: the turn below runs behind the tab.
  await page.locator(tab(long.topicId)).first().click();
  await expect(longRow).toBeVisible({ timeout: 20_000 });
  await page.locator(tab(short.topicId)).first().click();
  await expect(shortRow).toBeVisible();
  await expect(longShell.locator('[data-testid="chat-message-list"]')).toHaveAttribute("data-history", "complete", { timeout: 20_000 });

  const messageId = `tsi-hidden-turn-${Date.now()}`;
  const frame = { sessionKey: long.sessionKey, topicId: long.topicId };
  ws.send({ type: "stream:start", ...frame, messageId });
  for (const content of chunks) ws.send({ type: "stream:content_chunk", ...frame, content });
  const reply = longShell.locator('[data-testid="chat-message"]').filter({ hasText: needle });
  await expect(reply).toHaveCount(1, { timeout: 10_000 });
  await expect(longShell.locator('[data-composer-action="stop"]')).toHaveCount(1);
  ws.send({ type: "stream:end", ...frame, messageId });
  await expect(longShell.locator('[data-composer-action="stop"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(reply).toHaveCount(1);

  const L = { key: long.topicId, needle, ...long };
  return measureSwitch(page, L, { event: "click" }, () => page.locator(tab(long.topicId)).first().click());
}

function expectResident(label: string, s: Switch, opts: { subPixelSettle?: boolean } = {}): void {
  const r = s.report;
  const detail = `${label}: seq=${r.seq} trace=${r.trace.join(" ")} paneRenders=${s.paneRenders} commits=${s.commits} requests=${s.requests.join(",")}`;
  expect(r.firstContent, `${label}: content on the first frame after the input. ${detail}`).toBe(1);
  expect(r.seq, `${label}: no frame without the content after it landed. ${detail}`).toMatch(/^C+$/);
  if (opts.subPixelSettle) expect(r.rawJumpPx, `${label}: nothing moves by a pixel after the first frame. ${detail}`).toBeLessThan(1);
  else expect(r.jumpPx, `${label}: nothing moves after the first frame. ${detail}`).toBe(0);
  expect(r.sameShell, `${label}: the same shell node, not a remount. ${detail}`).toBe(true);
  expect([...s.reactRemounts, ...s.domRemounts], `${label}: no pane remounted. ${detail}`).toEqual([]);
  expect(s.requests, `${label}: nothing asked to the server for a pane already on the page. ${detail}`).toEqual([]);
  expect(s.paneRenders, `${label}: pane renders under the cap. ${detail}`).toBeLessThanOrEqual(RESIDENT_RENDER_CAP);
  expect(r.entrances, `${label}: no history row replays the entrance. ${detail}`).toBe(0);
}

test.describe("a tab switch is instant", () => {
  test("a resident chat is final on the first frame, by click, Ctrl+Tab, sidebar row and palette", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-01" });
    test.setTimeout(180_000);
    const long = await seedChat(request, "TSI long chat", LONG_COUNT, "LONG-END", true);
    const short = await seedChat(request, "TSI short chat", SHORT_COUNT, "SHORT-END");
    const openedAt = Date.now();
    await seedPaneStore(request, () => ({
      panes: {
        [long.topicId]: { id: long.topicId, type: "chat", title: "", topicId: long.topicId, openedAt },
        [short.topicId]: { id: short.topicId, type: "chat", title: "", topicId: short.topicId, openedAt },
      },
      groups: { "group:default": { id: "group:default", paneIds: [long.topicId, short.topicId], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await installProbe(page);
    await installMeter(page);
    await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
    await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), short.topicId);
    await goToApp(page);
    const shortRow = page.locator(`[data-pane-shell="${short.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "SHORT-END" });
    const longRow = page.locator(`[data-pane-shell="${long.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "LONG-END" });
    await page.locator(tab(short.topicId)).first().click();
    await expect(shortRow).toBeVisible({ timeout: 20_000 });
    // First visit of the long chat (cold, not measured), then away from it: the
    // rest of its history is merged while it is hidden.
    await page.locator(tab(long.topicId)).first().click();
    await expect(longRow).toBeVisible({ timeout: 20_000 });
    await page.locator(tab(short.topicId)).first().click();
    await expect(shortRow).toBeVisible();
    await expect(page.locator(`[data-pane-shell="${long.topicId}"] [data-testid="chat-message-list"]`)).toHaveAttribute("data-history", "complete", { timeout: 20_000 });

    const L = { key: long.topicId, needle: "LONG-END", ...long };
    const S = { key: short.topicId, needle: "SHORT-END", ...short };
    const CLICK = { event: "click" };
    expectResident("click, back to the long chat", await measureSwitch(page, L, CLICK, () => page.locator(tab(long.topicId)).first().click()));
    expectResident("Ctrl+Tab", await measureSwitch(page, S, { event: "keydown", key: "Tab" }, () => page.keyboard.press("Control+Tab")));
    expectResident("Ctrl+Shift+Tab", await measureSwitch(page, L, { event: "keydown", key: "Tab" }, () => page.keyboard.press("Control+Shift+Tab")));
    const sideRow = (name: string) => page.locator('[aria-label="Topics sidebar"]').getByText(name, { exact: true }).first();
    expectResident("sidebar row", await measureSwitch(page, S, CLICK, () => sideRow("TSI short chat").click()));
    const palette = page.getByTestId("command-palette");
    await page.keyboard.press("Meta+k");
    await expect(palette).toBeVisible();
    await page.keyboard.type("TSI long chat");
    await expect(palette).toContainText("TSI long chat");
    expectResident("command palette", await measureSwitch(page, L, { event: "keydown", key: "Enter" }, () => page.keyboard.press("Enter")));
  });

  test("a chat whose turn ran while it was hidden is final on the first frame of the return", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-01" });
    test.setTimeout(180_000);
    // Before the fix the reply rose after the first frame, 2 runs out of 2: from
    // 616.1 to 615.1 px here, and in a probe that read the first frame before
    // the ResizeObserver, from the old bottom (667.6 px, 52 px too low). The
    // pins of the return ran in that observer, delivered after the frame's
    // animation callbacks, and its scrollToIndex stopped a pixel short.
    const s = await switchBackAfterHiddenTurn(page, request, ["HIDDEN-TICK-0 ", "HIDDEN-TICK-1 ", "HIDDEN-TICK-2 "], "HIDDEN-TICK-2");
    expectResident("click, back to the chat whose turn ran while it was hidden", s);
  });

  test("a chat whose long reply ran while it was hidden is at its bottom on the first frame of the return", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-01" });
    test.setTimeout(180_000);
    // Thirty paragraphs, taller than the viewport. Virtuoso measures the reply
    // a frame or two after the return; until then the true bottom is past the
    // end of the list it knows. Before the fix the first frame showed the old
    // bottom and the reply then jumped by 1230 px (red 2 runs out of 2).
    const paragraphs = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} of the hidden reply, long enough to wrap: ${"lorem ipsum dolor sit amet ".repeat(6)}\n\n`);
    const s = await switchBackAfterHiddenTurn(page, request, [...paragraphs, "HIDDEN-LONG-END"], "HIDDEN-LONG-END");
    // The one movement allowed is under a pixel: once measured, Virtuoso trades
    // the rows above the viewport for a padding of their whole-pixel sizes, and
    // the bottom settles by that rounding (0.08-0.63 px measured). The rounded
    // `jumpPx` reads that as 1 px whenever it crosses a half pixel.
    expectResident("click, back to the chat whose long reply ran while it was hidden", s, { subPixelSettle: true });
  });

  test("a chat whose history was completed while it was hidden is final on the first frame of the return", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-03" });
    test.setTimeout(180_000);
    const long = await seedChat(request, "TSI merged chat", LONG_COUNT, "MERGED-END", true);
    const short = await seedChat(request, "TSI plain chat", SHORT_COUNT, "PLAIN-END");
    const openedAt = Date.now();
    await seedPaneStore(request, () => ({
      panes: {
        [long.topicId]: { id: long.topicId, type: "chat", title: "", topicId: long.topicId, openedAt },
        [short.topicId]: { id: short.topicId, type: "chat", title: "", topicId: short.topicId, openedAt },
      },
      groups: { "group:default": { id: "group:default", paneIds: [long.topicId, short.topicId], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await installProbe(page);
    await installMeter(page);
    await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
    await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), short.topicId);
    const release = await holdOlderPages(page, long.sessionKey);
    await goToApp(page);
    const shortRow = page.locator(`[data-pane-shell="${short.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "PLAIN-END" });
    const longRow = page.locator(`[data-pane-shell="${long.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "MERGED-END" });
    const longList = page.locator(`[data-pane-shell="${long.topicId}"] [data-testid="chat-message-list"]`);
    await page.locator(tab(short.topicId)).first().click();
    await expect(shortRow).toBeVisible({ timeout: 20_000 });
    // First look at the long chat: its last page only, read to the bottom.
    await page.locator(tab(long.topicId)).first().click();
    await expect(longRow).toBeVisible({ timeout: 20_000 });
    await expect(longList).toHaveAttribute("data-history", "partial");
    await expect.poll(() => longList.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)), { timeout: 10_000 }).toBeLessThanOrEqual(1);
    await settlePanes(page);
    // Away, and the rest of the thread (1960 rows) is merged above it.
    await page.locator(tab(short.topicId)).first().click();
    await expect(shortRow).toBeVisible();
    release();
    await expect(longList).toHaveAttribute("data-history", "complete", { timeout: 20_000 });

    // Before the fix the first frame of the return painted rows 29-43 of the
    // 2000 (the old scroll offset over the merged list) and the last message a
    // frame later.
    const L = { key: long.topicId, needle: "MERGED-END", ...long };
    const s = await measureSwitch(page, L, { event: "click" }, () => page.locator(tab(long.topicId)).first().click());
    const r = s.report;
    const detail = `seq=${r.seq} trace=${r.trace.join(" ")} paneRenders=${s.paneRenders} commits=${s.commits} requests=${s.requests.join(",")}`;
    expect(r.firstContent, `the last message on the first frame after the input. ${detail}`).toBe(1);
    expect(r.seq, `no frame without it after that. ${detail}`).toMatch(/^C+$/);
    // Less than a pixel, not zero, and only here: the rows at the bottom were
    // never measured at their new indices, so the first frame renders fewer of
    // them at estimated heights, and once measured the content height changes
    // by its fractional part (616.0 -> 615.2 px measured). The rounded check of
    // TABSWITCH-01 would read that 0.8 px as a 1 px jump.
    expect(r.rawJumpPx, `nothing moves by a pixel or more after the first frame. ${detail}`).toBeLessThan(1);
    expect(r.sameShell, `the same shell node. ${detail}`).toBe(true);
    expect([...s.reactRemounts, ...s.domRemounts], `no pane remounted. ${detail}`).toEqual([]);
    expect(s.requests, `nothing asked to the server. ${detail}`).toEqual([]);
    expect(s.paneRenders, `pane renders under the cap. ${detail}`).toBeLessThanOrEqual(MERGED_RENDER_CAP);
    expect(r.entrances, `no history row replays the entrance. ${detail}`).toBe(0);
  });

  test("a reader scrolled up in a chat whose history was completed while hidden finds the row they were reading, still, on the first frame", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-03" });
    test.setTimeout(180_000);
    const long = await seedChat(request, "TSI read-up chat", LONG_COUNT, "READUP-END", true);
    const short = await seedChat(request, "TSI side chat", SHORT_COUNT, "SIDE-END");
    const openedAt = Date.now();
    await seedPaneStore(request, () => ({
      panes: {
        [long.topicId]: { id: long.topicId, type: "chat", title: "", topicId: long.topicId, openedAt },
        [short.topicId]: { id: short.topicId, type: "chat", title: "", topicId: short.topicId, openedAt },
      },
      groups: { "group:default": { id: "group:default", paneIds: [long.topicId, short.topicId], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await installProbe(page);
    await installMeter(page);
    await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
    await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), short.topicId);
    const release = await holdOlderPages(page, long.sessionKey);
    await goToApp(page);
    const shortRow = page.locator(`[data-pane-shell="${short.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "SIDE-END" });
    const longRow = page.locator(`[data-pane-shell="${long.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "READUP-END" });
    const longList = page.locator(`[data-pane-shell="${long.topicId}"] [data-testid="chat-message-list"]`);
    await page.locator(tab(short.topicId)).first().click();
    await expect(shortRow).toBeVisible({ timeout: 20_000 });
    await page.locator(tab(long.topicId)).first().click();
    await expect(longRow).toBeVisible({ timeout: 20_000 });
    await expect(longList).toHaveAttribute("data-history", "partial");
    await expect.poll(() => longList.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)), { timeout: 10_000 }).toBeLessThanOrEqual(1);
    await settlePanes(page);
    // The reader goes up some 2000 px with the wheel, inside the first page.
    const box = (await longList.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 4; i++) {
      const before = await longList.evaluate((el) => el.scrollTop);
      await page.mouse.wheel(0, -500);
      await expect.poll(() => longList.evaluate((el) => el.scrollTop)).toBeLessThan(before);
    }
    let last = -1;
    await expect.poll(async () => {
      const st = await longList.evaluate((el) => el.scrollTop);
      const still = st === last;
      last = st;
      return still;
    }, { intervals: [250] }).toBe(true);
    await settlePanes(page);
    const reading = await topRow(longList);
    expect(reading.text, "a numbered row at the top of the list").not.toBe("");
    // Away, and the rest of the thread (1960 rows) is merged above that row.
    await page.locator(tab(short.topicId)).first().click();
    await expect(shortRow).toBeVisible();
    release();
    await expect(longList).toHaveAttribute("data-history", "complete", { timeout: 20_000 });

    const R = { key: long.topicId, needle: reading.text, ...long };
    const s = await measureSwitch(page, R, { event: "click" }, () => page.locator(tab(long.topicId)).first().click());
    const back = await topRow(longList);
    const r = s.report;
    const detail = `reading=${JSON.stringify(reading)} back=${JSON.stringify(back)} seq=${r.seq} trace=${r.trace.join(" ")}`;
    expect(r.firstContent, `the row they were reading on the first frame after the input. ${detail}`).toBe(1);
    expect(r.seq, `no frame without it after that. ${detail}`).toMatch(/^C+$/);
    // Before the fix the rows were rendered at estimated heights on the first
    // frame and moved by 72-99 px once measured, sometimes back and forth.
    expect(r.rawJumpPx, `nothing moves by a pixel or more after the first frame. ${detail}`).toBeLessThan(1);
    // And at the place they left it, not some 440 px lower: the anchor was the
    // first row Virtuoso rendered, 400 px of overscan above the viewport.
    expect(back.text, `the same row at the top. ${detail}`).toBe(reading.text);
    expect(Math.abs(back.offset - reading.offset), `at the same offset from the top. ${detail}`).toBeLessThan(1);
    expect(r.entrances, `no history row replays the entrance. ${detail}`).toBe(0);
  });

  test("a chat in another group shows its skeleton on the first frame and lands without a jump", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-02" });
    test.setTimeout(180_000);
    const main = await seedChat(request, "TSI main chat", LONG_COUNT, "MAIN-END", true);
    const other = await seedChat(request, "TSI other group chat", SHORT_COUNT, "OTHER-END");
    const SPACE = "tsi-space-2";
    const openedAt = Date.now();
    await seedPaneStore(request, () => ({
      panes: {
        [main.topicId]: { id: main.topicId, type: "chat", title: "", topicId: main.topicId, openedAt },
        [other.topicId]: { id: other.topicId, type: "chat", title: "", topicId: other.topicId, openedAt, spaceId: SPACE },
      },
      groups: { "group:default": { id: "group:default", paneIds: [main.topicId, other.topicId], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
      spaces: { [SPACE]: { id: SPACE, name: "TSI Group", order: 1, updatedAt: openedAt } },
    }));
    await installProbe(page);
    await installMeter(page);
    await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
    await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), main.topicId);
    await goToApp(page);
    await expect(page.locator(`[data-pane-shell="${main.topicId}"] [data-testid="chat-message"]`).filter({ hasText: "MAIN-END" })).toBeVisible({ timeout: 20_000 });

    const M = { key: main.topicId, needle: "MAIN-END", ...main };
    const O = { key: other.topicId, needle: "OTHER-END", ...other };
    const CLICK = { event: "click" };
    const toOther = await measureSwitch(page, O, CLICK, () => page.getByTestId("space-row").filter({ hasText: "TSI Group" }).first().click());
    const back = await measureSwitch(page, M, CLICK, () => page.getByTestId("space-row").first().click());
    for (const [label, s] of [["to the other group", toOther], ["back to the first group", back]] as const) {
      const r = s.report;
      const detail = `${label}: seq=${r.seq} trace=${r.trace.join(" ")}`;
      expect(r.seq[0], `${label}: the first frame holds the skeleton or the content, never an empty pane. ${detail}`).not.toBe(".");
      expect(r.seq, `${label}: skeleton, then content, and nothing empty in between. ${detail}`).toMatch(/^S*C+$/);
      expect(r.jumpPx, `${label}: no jump once the content is there. ${detail}`).toBe(0);
      expect(r.entrances, `${label}: no history row replays the entrance. ${detail}`).toBe(0);
    }
    // The first group's chat was seen at rest at the bottom before the switch:
    // it mounts again from the sizes it measured (listStateCache). Measured 14
    // skeleton frames without them (both runs), 6-8 with them.
    const backSkeleton = back.report.seq.match(/^S*/)![0].length;
    expect(backSkeleton, `back to the first group: the chat mounts from what it measured. seq=${back.report.seq}`).toBeLessThanOrEqual(REMOUNT_SKELETON_CAP);
  });

  test("with a server that answers in 5 s a tab switch is still final on the first frame and no slower than with a fast server", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-04" });
    test.setTimeout(180_000);
    const a = await seedChat(request, "TSI slow A", SHORT_COUNT, "SLOW-A-END");
    const b = await seedChat(request, "TSI slow B", SHORT_COUNT, "SLOW-B-END");
    const openedAt = Date.now();
    await seedPaneStore(request, () => ({
      panes: {
        [a.topicId]: { id: a.topicId, type: "chat", title: "", topicId: a.topicId, openedAt },
        [b.topicId]: { id: b.topicId, type: "chat", title: "", topicId: b.topicId, openedAt },
      },
      groups: { "group:default": { id: "group:default", paneIds: [a.topicId, b.topicId], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await installProbe(page);
    await installMeter(page);
    await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
    await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), b.topicId);
    await goToApp(page);
    const rowOf = (id: string, needle: string) => page.locator(`[data-pane-shell="${id}"] [data-testid="chat-message"]`).filter({ hasText: needle });
    await page.locator(tab(b.topicId)).first().click();
    await expect(rowOf(b.topicId, "SLOW-B-END")).toBeVisible({ timeout: 20_000 });
    await page.locator(tab(a.topicId)).first().click();
    await expect(rowOf(a.topicId, "SLOW-A-END")).toBeVisible({ timeout: 20_000 });
    // The yardstick, taken on this runner under this load with the server still
    // fast: the same two switches, measured. The slow-server switches below are
    // judged against it, never against a fixed number of milliseconds.
    const baselineMs: number[] = [];
    for (const [target, id] of [[{ key: b.topicId, needle: "SLOW-B-END", ...b }, b.topicId], [{ key: a.topicId, needle: "SLOW-A-END", ...a }, a.topicId]] as const) {
      const s = await measureSwitch(page, target, { event: "click" }, () => page.locator(tab(id)).first().click());
      expect(s.report.firstContent, `baseline: content on the first frame. seq=${s.report.seq}`).toBe(1);
      baselineMs.push(s.report.firstContentMs ?? Number.POSITIVE_INFINITY);
    }
    const baseline = Math.max(...baselineMs);
    // From here on every API answer takes 5 s: a switch that waits for one is
    // 5000 ms and hundreds of frames, which no machine load can fake.
    await page.route("**/api/**", async (route) => {
      await new Promise((r) => setTimeout(r, 5_000));
      await route.continue().catch(() => {});
    });
    const A = { key: a.topicId, needle: "SLOW-A-END", ...a };
    const B = { key: b.topicId, needle: "SLOW-B-END", ...b };
    for (const [label, target, id] of [["to B", B, b.topicId], ["back to A", A, a.topicId], ["to B again", B, b.topicId]] as const) {
      const s = await measureSwitch(page, target, { event: "click" }, () => page.locator(tab(id)).first().click());
      test.info().annotations.push({ type: "switch-ms", description: `chat ${label}: ${s.report.firstContentMs} ms` });
      expect(s.report.firstContent, `${label}: content on the first frame. seq=${s.report.seq}`).toBe(1);
      // Not a clock bound: a loaded runner stretches the milliseconds of the very
      // same first frame (red on three merge-queue groups, card 06c6027c). The
      // frame count holds on any machine, and a switch that waited for the 5 s
      // answer would also show a frame without the content or a request for it.
      // The time, relative: the same switch with a fast server costs `baseline`
      // on this runner, so the slow server must not add to it. A load that
      // stretches both stretches the yardstick too; a main thread blocked for a
      // second, or a wait on the 5 s answer, stretches only this one.
      expect(s.report.firstContentMs, `${label}: click to first content within 3x the same switch with a fast server (${baseline} ms)`).toBeLessThanOrEqual(3 * baseline);
      expect(s.report.seq, `${label}: final from the first frame on, no frame without the content. seq=${s.report.seq}`).toMatch(/^C+$/);
      expect(s.requests, `${label}: the switch asks nothing of the slow server`).toEqual([]);
    }
  });

  test("a terminal evicted by the residency cap shows its last screen or its skeleton from the first frame, never an empty pane", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TABSWITCH-02" });
    test.setTimeout(180_000);
    const term = await createTerminalSession(request, { name: "tsi-term", cols: 100, rows: 24 });
    const termPane = `terminal:${term.id}`;
    // Twelve light panes stay mounted (RESIDENCY_BUDGET.light): thirteen more
    // chats push the terminal out.
    const fillers: string[] = [];
    for (let i = 0; i < 13; i++) fillers.push((await seedChat(request, `TSI filler ${i}`, 2, `FILL${i}-END`)).topicId);
    const openedAt = Date.now();
    await seedPaneStore(request, () => ({
      panes: {
        [termPane]: { id: termPane, type: "terminal", title: "Terminal", terminalSessionId: term.id, openedAt },
        ...Object.fromEntries(fillers.map((id) => [id, { id, type: "chat", title: "", topicId: id, openedAt }])),
      },
      groups: { "group:default": { id: "group:default", paneIds: [termPane, ...fillers], splitRatio: 1, splitAxis: "horizontal" } },
      projects: {},
      groupOrder: ["group:default"],
      closedStack: [],
    }));
    await installProbe(page);
    await installMeter(page);
    await page.goto("/manifest.json", { waitUntil: "commit" }).catch(() => {});
    await page.evaluate((id) => localStorage.setItem("pane-store-focused-id", id), termPane);
    await goToApp(page);
    const termShell = page.locator(`[data-pane-shell="${termPane}"]`);
    await page.locator(tab(termPane)).first().click();
    await termShell.locator(".xterm").first().click();
    await page.keyboard.type("seq 1 3000\n");
    await expect(termShell.locator(".xterm-rows")).toContainText("2999", { timeout: 20_000 });
    const T = { key: termPane, needle: "2999", content: '.xterm-rows, [data-testid="terminal-text"]', topicId: term.id, sessionKey: term.id };
    // Twice: back to it with the copy of its last screen this device keeps, and
    // without one (another device, or a cleared cache), where the skeleton
    // stands in for it.
    for (const round of ["with its last screen", "without a copy of it"] as const) {
      for (const id of fillers) {
        await page.locator(tab(id)).first().click();
        await expect(page.locator(`[data-pane-shell="${id}"]`)).toHaveAttribute("data-pane-visible", "1");
      }
      // Evicted: its shell leaves the page once the dwell and the delay are over.
      await expect(termShell).toHaveCount(0, { timeout: 30_000 });
      if (round === "without a copy of it") await page.evaluate(() => localStorage.removeItem("terminal-scrollback-cache"));
      const s = await measureSwitch(page, T, { event: "click" }, () => page.locator(tab(termPane)).first().click());
      const r = s.report;
      const detail = `${round}: seq=${r.seq} trace=${r.trace.join(" ")}`;
      // Before the fix: the last screen on the first frame, then four to six
      // frames of an empty terminal until the replay was drawn (C.....C), and
      // with no copy, empty frames from the first one.
      expect(r.seq[0], `the first frame holds the last screen or the skeleton, never an empty pane. ${detail}`).not.toBe(".");
      expect(r.seq, `skeleton or last screen, then the terminal, and nothing empty in between. ${detail}`).toMatch(/^[SC]*C+$/);
      expect(r.seq, `no empty frame at all. ${detail}`).not.toContain(".");
      expect(r.rawJumpPx, `the last screen and the terminal drawn over it line up. ${detail}`).toBeLessThan(1);
    }
    await deleteTerminalSession(request, term.id).catch(() => {});
  });
});
