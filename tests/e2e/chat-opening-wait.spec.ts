/**
 * The loading rows of an opening chat: only when the chat is late. A chat ready
 * sooner opens on the clean ground and never flashes them; one that is really
 * slow still says that it is loading.
 *
 * Read frame by frame, on what is PAINTED (visibility and opacity, not presence):
 * a flash of a tenth of a second is a handful of frames that no waiting
 * assertion ever sees.
 *
 * @covers CHAT-OPENWAIT-01
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, unarchiveTopic } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT", viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 90_000 });

/** The contract, written here on purpose: a threshold moved in the app must fail. */
const AFTER_MS = 600;
/** The app counts from the mount, the probe from the first frame of the pane. */
const FRAMES_OF_SLACK_MS = 60;

interface Frame { t: number; loading: boolean; top: number | null }
type Probed = Window & { __opening: { frames: Frame[]; stop: boolean } };

const created: string[] = [];
test.afterEach(async ({ request }) => {
  for (const id of created.splice(0)) await deleteTopic(request, id).catch(() => {});
});

async function seedChat(request: APIRequestContext, name: string, rows: number, end: string) {
  const topic = (await createTopic(request, name)) as { id: string; sessionKey?: string };
  created.push(topic.id);
  const sessionKey = topic.sessionKey ?? `topic:${topic.id.slice(0, 8)}`;
  for (let i = 0; i < rows; i++) {
    await seedMessage(request, { sessionKey, role: i % 2 === 1 ? "assistant" : "user", content: i === rows - 1 ? `${end} ultima riga` : `Riga ${i}. ${"Una frase di prova che riempie la colonna. ".repeat(3)}` });
  }
  await unarchiveTopic(request, topic.id);
  return { id: topic.id, sessionKey, end };
}

/** One entry per frame from the first one that shows the pane of `id`. */
const watch = (page: Page, id: string, end: string) => page.evaluate(({ id, end }) => {
  const w = window as unknown as Probed;
  const probe: Probed["__opening"] = { frames: [], stop: false };
  w.__opening = probe;
  let start = 0;
  const painted = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden") return false;
    for (let n: Element | null = el; n; n = n.parentElement) if (Number(getComputedStyle(n).opacity) < 0.02) return false;
    return true;
  };
  const look = () => {
    const shell = document.querySelector(`[data-pane-shell="${CSS.escape(id)}"]`);
    if (shell && shell.getBoundingClientRect().width > 0) {
      const now = performance.now();
      start ||= now;
      const row = [...shell.querySelectorAll('[data-testid="chat-message"]')].find((m) => (m.textContent ?? "").includes(end));
      probe.frames.push({
        t: Math.round(now - start),
        loading: [...shell.querySelectorAll('[data-testid="chat-skeleton"], [data-preview-tail]')].some(painted),
        top: row && painted(row) ? Math.round(row.getBoundingClientRect().top * 10) / 10 : null,
      });
    }
    if (!probe.stop) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}, { id, end });

/** Opens a chat this page has never seen, its history held for `held` ms. */
async function openHeld(page: Page, request: APIRequestContext, held: number): Promise<Frame[]> {
  const host = await seedChat(request, "Icone del menu", 4, "HOST-END");
  const chat = await seedChat(request, "Rifinire la landing", 6, "CHAT-END");
  await resetPaneStore(request, [host.id]);
  await goToApp(page);
  await expect(page.locator('[data-testid="chat-message"]:visible').filter({ hasText: host.end }).first()).toBeVisible({ timeout: 20_000 });
  await page.route(`**/history/${encodeURIComponent(chat.sessionKey)}**`, async (route) => {
    await new Promise((r) => setTimeout(r, held));
    await route.continue();
  });
  await watch(page, chat.id, chat.end);
  await page.evaluate((topicId) => window.dispatchEvent(new CustomEvent("topics:open-topic", { detail: { topicId, mode: "permanent" } })), chat.id);
  await expect(page.locator(`[data-pane-shell="${chat.id}"] [data-testid="chat-message"]`).filter({ hasText: chat.end })).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(700);
  const frames = await page.evaluate(() => {
    const probe = (window as unknown as Probed).__opening;
    probe.stop = true;
    return probe.frames;
  });
  const loading = frames.filter((f) => f.loading).map((f) => f.t);
  console.log(`[opening] held ${held}: ${frames.length} frames, loading rows ${loading.length ? `${loading[0]} to ${loading.at(-1)} ms (${loading.length} frames)` : "never"}, content at ${frames.find((f) => f.top !== null)?.t} ms`);
  return frames;
}

/** Once it is there, the last message stays where it landed. */
function expectStill(frames: Frame[]) {
  const tops = frames.map((f) => f.top).filter((t): t is number => t !== null);
  expect(Math.max(...tops) - Math.min(...tops), `the last message moved: ${[...new Set(tops)].join(" > ")}`).toBeLessThanOrEqual(1);
}

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`a chat ready in time never shows the loading rows (${reducedMotion})`, async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion });
    const frames = await openHeld(page, request, 150);
    expect(frames.find((f) => f.top !== null)!.t, "the chat is ready before the threshold").toBeLessThan(AFTER_MS);
    expect(frames.filter((f) => f.loading).map((f) => f.t), "frames with the loading rows, in ms from the opening").toEqual([]);
    expectStill(frames);
  });

  test(`a slow chat shows them, from the threshold on (${reducedMotion})`, async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion });
    const frames = await openHeld(page, request, 1_800);
    const first = frames.find((f) => f.loading);
    expect(first, "a slow chat says that it is loading").toBeTruthy();
    expect(first!.t).toBeGreaterThanOrEqual(AFTER_MS - FRAMES_OF_SLACK_MS);
    expect(first!.t).toBeLessThanOrEqual(AFTER_MS + 400);
    const content = frames.findIndex((f) => f.top !== null);
    const between = frames.slice(frames.indexOf(first!), content - 1);
    expect(between.length).toBeGreaterThan(10);
    expect(between.filter((f) => !f.loading).map((f) => f.t), "they stay until the messages are there").toEqual([]);
    expect(frames.slice(content + 1).some((f) => f.loading), "and go with them").toBe(false);
    expectStill(frames);
  });
}
