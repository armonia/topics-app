/**
 * A FILE GROWS IN ITS CARD WHILE THE MODEL WRITES IT.
 *
 * The owner (28/12): "wherever possible there should be the stream of
 * everything". A file of a hundred lines took the model a minute, and all that
 * time its row said the name and nothing else.
 *
 * Real turns on the native runtime; only the model is fake, and it holds the
 * arguments back like the real API unless the tool asks for them as they come.
 *
 * @covers CHAT-TOOL-19
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { livePhotos } from "./helpers/live-photo";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";

const LINES = 60;
// The first eight are long, so they take seconds to arrive: a slow machine still sees the box before it is full.
const NOTE = ` // ${"the reason this value is here, in a few words; ".repeat(4)}`;
const FILE = Array.from({ length: LINES }, (_, i) => `export const row${i + 1} = "value ${i + 1}";${i < 8 ? NOTE : ""}`).join("\n") + "\n";

hermetic(test);

test.describe("a file being written", () => {
  test.describe.configure({ timeout: 120_000 });
  let fake: FakeAnthropic | null = null;
  let undoFake: (() => void) | null = null;
  let workspace = "";
  const native = async (body: { on: boolean; workspace?: string }) => (await fetch(`${E2E_BASE}/api/test/native-runtime`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json();

  test.beforeAll(async () => {
    fake = await startFakeAnthropic({
      slowfile: [{ tools: [{ name: "write_file", argStreamMs: 26_000, input: { path: "src/rows.ts", content: FILE } }] }],
    });
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "file-written-"));
    expect(await native({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    // Switching the runtime off waits for the last turn, which writes its file for 26 seconds.
    test.setTimeout(120_000);
    await native({ on: false }).catch(() => {});
    undoFake?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  const open = async (page: Page, name: string) => {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(name));
    await page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ }).waitFor({ state: "visible", timeout: 15_000 });
  };

  for (const width of [390, 1440]) {
    test(`its name, then its last lines, with nothing moving under the reader, at ${width}`, async ({ page, request, chatPage, context }, info) => {
      const size = { width, height: width === 390 ? 844 : 900 };
      await page.setViewportSize(size);
      const topic = await createTopic(request, `file-written-${width}-${Date.now()}`);
      await patchTopic(request, topic.id, { provider: "topics" });
      const sessionKey = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic.sessionKey as string;
      // Something to scroll back to.
      for (let i = 0; i < 6; i++) await seedMessage(request, { sessionKey, role: i % 2 ? "assistant" : "user", content: `Earlier message ${i + 1}.\n\n${"A line of an older answer, long enough to wrap. ".repeat(12)}` });
      await resetPaneStore(request, [topic.id]);
      const photos = livePhotos(page, info, width);
      try {
        const reader = await context.newPage();
        await reader.setViewportSize(size);
        await open(reader, topic.name);
        await open(page, topic.name);
        // Every frame of the card from its first line on: where the row is, how tall, how many lines it says.
        await page.evaluate(() => {
          const seen: Array<{ at: number; lines: number; bottom: number; tail: number }> = [];
          (window as unknown as { __file: typeof seen }).__file = seen;
          const look = () => {
            const row = document.querySelector('[data-testid^="tool-call-row-"]');
            const tail = row?.querySelector('[data-testid="file-writing-tail"]');
            const lines = Number(/\d+/.exec(row?.querySelector('[data-testid="file-writing-status"]')?.textContent ?? "")?.[0] ?? 0);
            if (row && tail && lines) seen.push({ at: performance.now(), lines, bottom: Math.round(row.getBoundingClientRect().bottom), tail: Math.round(tail.getBoundingClientRect().height) });
            requestAnimationFrame(look);
          };
          look();
        });
        await chatPage.sendMessage("SCEN:slowfile go");

        const row = page.locator('[data-testid^="tool-call-row-"]');
        await expect(row).toHaveCount(1, { timeout: 20_000 });
        await photos.at("file-name", expect(row).toContainText("rows.ts", { timeout: 5_000 }));
        const lines = row.getByTestId("file-writing-tail-line");
        await photos.at("file-first-lines", expect(lines.nth(1)).toBeVisible({ timeout: 15_000 }));
        await photos.at("file-writing", expect(lines).toHaveCount(8, { timeout: 20_000 }));
        // From the first line to past the eighth nothing under the card moves: it opened at its full height.
        const frames = await page.evaluate(() => (window as unknown as { __file: Array<{ at: number; lines: number; bottom: number; tail: number }> }).__file);
        const opened = frames.filter((f) => f.at > frames[0]!.at + 600);
        expect(opened[0]!.lines, "the reading starts before the box is full").toBeLessThan(8);
        expect(new Set(frames.map((f) => f.tail)).size).toBe(1);
        expect(new Set(opened.map((f) => f.bottom)).size).toBe(1);
        // The name is in the title and nowhere else.
        expect((await row.innerText()).match(/rows\.ts/g)).toHaveLength(1);
        await expect(row.getByTestId("tool-queued")).toHaveText("sta scrivendo il file…");
        const status = row.getByTestId("file-writing-status");
        const arrived = async () => Number(/^(\d+) righe finora$/.exec(await status.innerText())?.[1] ?? 0);
        const height = async () => (await row.boundingBox())!.height;

        // The other window opens on it halfway: the tail is there once, and goes on.
        await reader.reload();
        const there = reader.locator('[data-testid^="tool-call-row-"]').getByTestId("file-writing-tail-line");
        await expect(there).toHaveCount(8, { timeout: 10_000 });
        const shown = (await there.allInnerTexts()).slice(0, -1).map((l) => Number(/row(\d+) =/.exec(l)?.[1]));
        expect(shown).toEqual(shown.map((_, i) => shown[0]! + i));

        // It grows, and the card does not.
        const [first, before] = [await arrived(), await height()];
        await expect.poll(arrived, { timeout: 5_000 }).toBeGreaterThan(first + 3);
        expect(await height()).toBe(before);

        // A reader who went up stays where they are while it goes on.
        const scroller = page.locator("[data-virtuoso-scroller]").first();
        await scroller.hover();
        await page.mouse.wheel(0, -600);
        const old = page.getByText("Earlier message 5.").first();
        await expect(old).toBeInViewport();
        // The scroll has settled once two readings in a row agree.
        let last = NaN;
        await expect.poll(async () => { const y = (await old.boundingBox())!.y; const still = y === last; last = y; return still; }, { intervals: [150] }).toBe(true);
        const [y, seen] = [last, await arrived()];
        await expect.poll(arrived, { timeout: 5_000 }).toBeGreaterThan(seen + 3);
        expect(Math.abs((await old.boundingBox())!.y - y)).toBeLessThanOrEqual(1);
        await photos.shot("file-reader-up");

        await expect(page.getByText("FINE-slowfile").first()).toBeAttached({ timeout: 30_000 });
        expect(readFileSync(join(workspace, "src/rows.ts"), "utf8")).toBe(FILE);
      } finally {
        await deleteTopic(request, topic.id).catch(() => {});
      }
    });
  }
});
