/**
 * local-wait.spec.ts - a wait on the computer is visible (LOCALWAIT-01).
 *
 * A chat that waits for a file, a process or a launchd job shows a banner under its conversation: what it waits
 * for, since when, until when, and the button that withdraws it. The bell panel lists every open wait.
 *
 * The two reads of the screens are answered here (GET /api/local-waits, filtered by chat like the server does,
 * and DELETE /api/local-waits/:id): the server side is covered by `tests/integration/local-wait.test.ts`.
 */
import { mkdirSync } from "fs";
import { homedir } from "os";
import { expect, type Page } from "@playwright/test";
import { openOther } from "./helpers/bell-panel";
import { inboxBell } from "./helpers/phone-home-tools";
import { test } from "./fixtures/layout.fixture";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { sessionKeyOf } from "./helpers/attention";
import { goToApp } from "./helpers";
import { openChatWork, WORK_LINE } from "./helpers/chat-work";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

const SHOTS = `${homedir()}/.topics/media/local-wait`;
const HOUR = 3_600_000;

interface FakeWait {
  id: string;
  sessionKey: string;
  kind: "file" | "pid" | "launchd";
  target: string;
  contains: string | null;
  onChange: boolean;
  since: string;
  expiresAt: string;
  lastSeen: string | null;
}

function makeWait(id: string, sessionKey: string, kind: FakeWait["kind"], target: string, contains: string | null = null): FakeWait {
  return {
    id, sessionKey, kind, target, contains, onChange: false,
    since: new Date(Date.now() - 2 * HOUR).toISOString(),
    expiresAt: new Date(Date.now() + 5 * HOUR).toISOString(),
    lastSeen: null,
  };
}

async function fakeLocalWaits(page: Page, state: { waits: FakeWait[] }): Promise<{ deleted: string[] }> {
  const deleted: string[] = [];
  await page.route("**/api/local-waits*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const key = new URL(route.request().url()).searchParams.get("session_key");
    await route.fulfill({ json: { waits: key ? state.waits.filter((w) => w.sessionKey === key) : state.waits } });
  });
  await page.route("**/api/local-waits/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    const waitId = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    deleted.push(waitId);
    state.waits = state.waits.filter((w) => w.id !== waitId);
    await route.fulfill({ json: { waitId, cancelled: true } });
  });
  return { deleted };
}

const topicIds: string[] = [];

test.describe("A wait on the computer is visible", () => {
  let chatId = "";
  let chatKey = "";

  test.beforeAll(async ({ request }) => {
    mkdirSync(SHOTS, { recursive: true });
    const chat = await createTopic(request, "Chat waiting on the computer", { provider: "topics" });
    topicIds.push(chat.id);
    chatId = chat.id;
    chatKey = await sessionKeyOf(request, chatId);
  });

  test.afterAll(async ({ request }) => {
    for (const id of topicIds) await deleteTopic(request, id);
  });

  for (const width of [375, 768, 1440, 3440]) {
    test(`banner and list at ${width}px, and cancel withdraws the wait`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "LOCALWAIT-01" });
      await page.setViewportSize({ width, height: width === 375 ? 812 : width === 3440 ? 1440 : 900 });
      const state = {
        waits: [
          makeWait("wait-file", chatKey, "file", "/Users/me/test-run/result.txt", "DONE"),
          makeWait("wait-job", chatKey, "launchd", "com.example.nightly-build"),
        ],
      };
      const fake = await fakeLocalWaits(page, state);
      await resetPaneStore(page.request, [chatId]);
      await goToApp(page);

      // Shut panel: the row names the first wait with its hour and counts the other.
      const row = page.locator(WORK_LINE);
      await expect(row.getByTestId("chat-standing")).toContainText("result.txt", { timeout: 15000 });
      await expect(row.getByTestId("chat-work-waits")).toHaveText("1");
      const sidebar = page.locator('[aria-label="Topics sidebar"]');
      if (width < 800 && (await sidebar.getAttribute("data-drawer")) === "open") {
        await page.keyboard.press("ControlOrMeta+b");
        await expect(sidebar).toHaveAttribute("data-drawer", "closed", { timeout: 5_000 });
      }
      const until = row.getByTestId("chat-standing-until");
      await expect(until).toContainText(/^fino al/);
      expect(await until.evaluate((el) => el.scrollWidth <= el.clientWidth), "until when is whole").toBe(true);
      await page.screenshot({ path: `${SHOTS}/row-${width}.png` });

      await openChatWork(page);
      const banner = page.getByTestId("local-wait-banner");
      await expect(banner).toBeVisible({ timeout: 15000 });
      await expect(banner.getByTestId("local-wait")).toHaveCount(2);
      await expect(banner).toContainText("/Users/me/test-run/result.txt");
      const box = (await banner.boundingBox())!;
      expect(box.x + box.width, "the banner leaves the window").toBeLessThanOrEqual(width + 0.5);
      await page.screenshot({ path: `${SHOTS}/chat-${width}.png` });

      // The panel or the sheet is over the bell on a narrow window.
      await page.keyboard.press("Escape");
      if (await page.getByTestId("chat-work-panel").isVisible()) await page.getByTestId("chat-work-close").click();
      await (await inboxBell(page)).click();
      // What an agent waits for asks the person nothing: it is under «Other», by the chat's name and with no path.
      await openOther(page, "waits");
      const list = page.getByTestId("inbox-panel").getByTestId("local-waits-list");
      await expect(list).not.toContainText("/Users/");
      await expect(list).toBeVisible({ timeout: 10000 });
      await expect(list.getByTestId("local-wait")).toHaveCount(2);
      await list.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/list-${width}.png` });

      await list.locator('[data-wait-id="wait-job"]').getByTestId("local-wait-cancel").getByRole("button").click();
      await expect.poll(() => fake.deleted).toEqual(["wait-job"]);
      await expect(list.getByTestId("local-wait")).toHaveCount(1, { timeout: 10000 });
    });
  }
});
