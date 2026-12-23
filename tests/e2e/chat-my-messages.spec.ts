import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { deleteTopic, patchTopic } from "./helpers/api-fixtures";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { askOf, longChat } from "./helpers/long-chat";
import { E2E_HOME } from "./helpers/test-server";
import { nativeRuntime, openChat } from "./helpers/turn-end-sampler";
import { VISIBLE_CHAT_SCROLLER as SCROLLER } from "./helpers/wheel-scroll";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 120_000 });

/**
 * MY OWN MESSAGES, ONE GESTURE AWAY.
 *
 * The owner (23/12): "scroll easily to the messages I sent [...] pinned at the
 * top like a sticky the last message I sent when there is room [...] sessions of
 * thousands of prompts". The chat opens on its last 40 messages, so most of what
 * is walked through here is not loaded when the test starts.
 *
 * @covers CHAT-MYPROMPTS-01
 * @covers CHAT-MYPROMPTS-02
 */
const LINE = '[data-testid="my-prompt-line"]';
const shownLine = (page: Page) => page.locator(`${LINE}[data-shown="true"]`);

/** Px between the pinned line's bottom (or where it would be) and the nth message of the person. */
async function gapUnderLine(page: Page, n: number): Promise<number> {
  return page.evaluate(({ line, text }) => {
    const bar = document.querySelector(line)!.getBoundingClientRect();
    const row = Array.from(document.querySelectorAll('[data-role="user"]')).find((r) => r.textContent?.includes(text));
    return row ? row.getBoundingClientRect().top - bar.bottom : NaN;
  }, { line: LINE, text: `(${n})` });
}

/** The nth message rests just under the line: fully readable, and still. */
async function expectLanded(page: Page, n: number): Promise<void> {
  await expect.poll(() => gapUnderLine(page, n), { timeout: 20_000 }).toBeGreaterThanOrEqual(-1);
  await expect.poll(() => gapUnderLine(page, n)).toBeLessThan(60);
}

async function wheel(page: Page, dy: number): Promise<void> {
  const box = (await page.locator(SCROLLER).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, dy);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))));
}

test("the message being answered stays on one line at the top, and changes with what is read", async ({ page, request }) => {
  const chat = await longChat(request, "Listino e preventivi", 60);
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number };
    w.__cls = 0;
    try {
      new PerformanceObserver((l) => {
        for (const e of l.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node: Node | null }[] })[]) {
          if (e.sources?.some((s) => s.node instanceof Element && s.node.closest('nav [data-testid="my-prompt-line"], nav'))) w.__cls += e.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch { /* WebKit has no Layout Instability API */ }
  });
  await openChat(page, chat.name);
  await expect(page.locator(LINE)).toHaveCount(1);

  const seen = new Set<string>();
  for (let i = 0; i < 40; i++) {
    await wheel(page, -300);
    const state = await page.evaluate(({ line, sel }) => {
      const bar = document.querySelector(line)!;
      const box = bar.getBoundingClientRect();
      const list = Array.from(document.querySelectorAll(sel)).find((l) => (l as HTMLElement).offsetParent)!;
      const rows = Array.from(list.querySelectorAll('[data-role="user"]')).map((r) => r.getBoundingClientRect());
      return {
        shown: bar.getAttribute("data-shown") === "true",
        n: bar.getAttribute("data-prompt-number"),
        height: box.height,
        // A message of the person partly behind the line, with its body still readable below it.
        covered: rows.some((r) => r.top < box.bottom - 1 && r.bottom > box.bottom + 8),
      };
    }, { line: LINE, sel: '[data-testid="chat-message-list"]' });
    if (state.shown) {
      seen.add(state.n!);
      expect(state.covered, `the line covers the message it should stand for (#${state.n})`).toBe(false);
    }
    expect(state.height).toBeLessThanOrEqual(30);
  }
  expect(seen.size, `numbers seen: ${[...seen].join(", ")}`).toBeGreaterThan(3);
  expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBe(0);
  await deleteTopic(request, chat.id).catch(() => {});
});

test("the arrows and the list reach a message that is not loaded, and it lands clear of the line", async ({ page, request }) => {
  const chat = await longChat(request, "Ordini e magazzino", 90);
  await openChat(page, chat.name);
  await wheel(page, -400);
  await expect(shownLine(page)).toHaveCount(1);
  const from = Number(await page.locator(LINE).getAttribute("data-prompt-number"));
  await page.getByTestId("my-prompt-prev").click();
  await expectLanded(page, from - 1);
  // The line stays while the reader is walking, so the arrow can be pressed again.
  await page.getByTestId("my-prompt-prev").click();
  await expectLanded(page, from - 2);
  await page.getByTestId("my-prompt-next").click();
  await expectLanded(page, from - 1);

  await page.getByTestId("my-prompt-list-open").click();
  const filter = page.getByTestId("my-prompt-filter");
  await filter.fill("(3)");
  await expect(page.getByTestId("my-prompt-entry")).toHaveCount(1);
  await filter.press("Enter");
  await expectLanded(page, 3);
  await expect(page.locator(LINE)).toHaveAttribute("data-prompt-number", "3");

  await page.getByTestId("my-prompt-expand").click();
  await expect(page.getByTestId("my-prompt-text")).toHaveText(askOf(3));
  await deleteTopic(request, chat.id).catch(() => {});
});

test("a message far up a long chat is reached, in both directions", async ({ page, request }) => {
  // Long enough for the sizes of the rows never drawn to be a guess: at 130 a
  // jump that bounced between two places still landed.
  const chat = await longChat(request, "Assistenza clienti", 400);
  await openChat(page, chat.name);
  await wheel(page, -400);
  for (const n of [215, 390, 40]) {
    await page.getByTestId("my-prompt-list-open").click();
    await page.getByTestId("my-prompt-filter").fill(`(${n})`);
    await page.getByTestId("my-prompt-filter").press("Enter");
    await expectLanded(page, n);
    await expect(page.locator(LINE)).toHaveAttribute("data-prompt-number", String(n));
  }
  await deleteTopic(request, chat.id).catch(() => {});
});

test("Alt+arrows walk through them from an empty field, and leave a field with text alone", async ({ page, request }) => {
  const chat = await longChat(request, "Turni di gennaio", 35);
  await openChat(page, chat.name);
  const field = page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ });
  await field.click();
  await expect(shownLine(page)).toHaveAttribute("data-prompt-number", "35");
  await field.press("Alt+ArrowUp");
  await field.press("Alt+ArrowUp");
  await field.press("Alt+ArrowUp");
  // The top of the last answer, then the two before it.
  await expect(page.locator(LINE)).toHaveAttribute("data-prompt-number", "33");
  await expectLanded(page, 33);
  await field.fill("sto scrivendo");
  await field.press("Alt+ArrowUp");
  await expect(page.locator(LINE)).toHaveAttribute("data-prompt-number", "33");
  await deleteTopic(request, chat.id).catch(() => {});
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 } });
  test("the line has 44 px targets and the list is a sheet", async ({ page, request }) => {
    const chat = await longChat(request, "Preventivo Rossi", 30);
    await openChat(page, chat.name);
    await wheel(page, -400);
    await expect(shownLine(page)).toHaveCount(1);
    const box = (await page.getByTestId("my-prompt-prev").boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(43);
    await page.getByTestId("my-prompt-list-open").click();
    const sheet = (await page.getByTestId("my-prompt-list").boundingBox())!;
    expect(sheet.width).toBeGreaterThan(330);
    await page.getByTestId("my-prompt-filter").fill("(2)");
    await page.getByTestId("my-prompt-entry").first().click();
    await expectLanded(page, 2);
    await deleteTopic(request, chat.id).catch(() => {});
  });
});

test.describe("while an answer is arriving", () => {
  let fake: FakeAnthropic | null = null;
  let undo: (() => void) | null = null;
  let workspace = "";
  test.beforeAll(async () => {
    fake = await startFakeAnthropic({ long: [{ textPieces: 120, pieceMs: 120, pieceFill: "la risposta continua ad arrivare, una frase dopo l'altra, e intanto si legge altrove.\n\n" }] });
    undo = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "my-messages-"));
    expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    await nativeRuntime({ on: false }).catch(() => {});
    undo?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  test("a jump is not taken back to the bottom", async ({ page, request }) => {
    const chat = await longChat(request, "Backup della notte", 60);
    await patchTopic(request, chat.id, { provider: "topics" });
    await openChat(page, chat.name);
    const field = page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ });
    await field.fill("SCEN:long raccontami tutto");
    await page.getByTestId("chat-send").or(page.getByRole("button", { name: /^(Invia|Send)/ })).first().click();
    await expect(page.getByTestId("chat-streaming-indicator")).toBeVisible({ timeout: 15_000 });
    await expect(shownLine(page)).toHaveAttribute("data-prompt-number", "61", { timeout: 12_000 });

    await page.getByTestId("my-prompt-list-open").click();
    await page.getByTestId("my-prompt-filter").fill("(12)");
    await page.getByTestId("my-prompt-filter").press("Enter");
    await expectLanded(page, 12);
    // Every frame from here to the end of the turn: longer than the two seconds
    // a jump used to be protected for, with the answer still growing.
    const live = page.getByTestId("live-turn-dock");
    await expect(live).toBeVisible();
    await page.evaluate((text) => {
      const w = window as unknown as { __rest: { from: number; ms: number; moved: number } };
      const top = () => Array.from(document.querySelectorAll('[data-role="user"]')).find((r) => r.textContent?.includes(text))?.getBoundingClientRect().top ?? Infinity;
      const start = performance.now();
      w.__rest = { from: top(), ms: 0, moved: 0 };
      const frame = () => {
        w.__rest.moved = Math.max(w.__rest.moved, Math.abs(top() - w.__rest.from));
        w.__rest.ms = performance.now() - start;
        requestAnimationFrame(frame);
      };
      frame();
    }, "(12)");
    await expect(live).toHaveCount(0, { timeout: 30_000 });
    const rest = await page.evaluate(() => (window as unknown as { __rest: { ms: number; moved: number } }).__rest);
    expect(rest.ms).toBeGreaterThan(3_000);
    expect(rest.moved).toBeLessThanOrEqual(1);
    await deleteTopic(request, chat.id).catch(() => {});
  });
});
