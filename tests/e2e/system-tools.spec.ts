/**
 * TOOL SOURCES (openspec contesto-e-memoria, T4).
 *
 * TOOLS-01: System > Tools lists every source of tools with its weight, the
 * sessions of the last 30 days that called it and its lever. A gateway child
 * with a heavy weight and no call shows the zero-of-283 count and the mount
 * switch; parking it is one write to `/api/tool-sources/park`, the row says
 * the parked label, and the same row with the same switch is in System > Harness.
 *
 * `/api/tool-sources` is faked with an in-memory answer that keeps the parked
 * state, the way the real route does; the scan, the cache and the gateway call
 * are the server tests' (`tool-usage.test.ts`, `tool-sources.test.ts`).
 * The clip lands in `videos/system/TOOLS-01.webm`.
 *
 * @covers CTX-TOOLS-01
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { VIDEO_ON } from "./video-evidence";
import type { ToolSource, ToolSourcesResponse } from "../../shared/tool-sources";

hermetic(test);
test.use({ video: VIDEO_ON });

const VIDEO_DIR = resolve(__dirname, "../../videos/system");
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

const child = (name: string, tokens: number, sessions: number): ToolSource => ({
  id: `child:hub/${name}`, kind: "gateway-child", label: name, gateway: "hub", tokens, sessions,
  lever: { type: "park", gateway: "hub", child: name, parked: false },
});

async function stage(page: Page) {
  const sources: ToolSource[] = [
    child("archive", 3_700, 0),
    child("mail", 1_200, 41),
    { id: "builtin:Bash", kind: "builtin", label: "Bash", tokens: 3_400, sessions: 283, lever: { type: "deny", rule: "Bash", on: true } },
  ];
  const posts: unknown[] = [];
  await page.route("**/api/tool-sources**", async (route, request) => {
    if (request.method() === "POST") {
      const body = request.postDataJSON() as { child: string; parked: boolean };
      posts.push(body);
      const row = sources.find((s) => s.id === `child:hub/${body.child}`);
      if (row?.lever?.type === "park") row.lever.parked = body.parked;
      return route.fulfill(json({ ok: true, parked: body.parked }));
    }
    const answer: ToolSourcesResponse = { windowDays: 30, sessionsTotal: 283, scanPending: 0, measuredSession: "s-1", sources, settingsInvalid: false };
    return route.fulfill(json(answer));
  });
  await page.route("**/api/harness-startup**", (route) => route.fulfill(json({ harness: "claude-code", latest: null, recent: [], settings: { deny: [], skillOverrides: {} }, settingsInvalid: false, serverNames: {}, recordedSince: "2.1.334" })));
  return { posts };
}

async function openSection(page: Page, id: "tools" | "harness") {
  await goToApp(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "system-page" } })));
  await expect(page.getByTestId("system-pane")).toBeVisible({ timeout: 15_000 });
  await page.getByTestId(`system-nav-${id}`).click();
  await expect(page.getByTestId("tool-sources")).toBeVisible();
}

test("un server pesante che nessuno chiama si parcheggia (TOOLS-01)", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CTX-TOOLS-01" });
  await page.setViewportSize({ width: 1440, height: 900 });
  const { posts } = await stage(page);
  await openSection(page, "tools");

  const archive = page.locator('[data-testid="tool-source"][data-id="child:hub/archive"]');
  await expect(archive.getByTestId("tool-source-usage")).toHaveText("0 sessioni su 283 in 30 giorni");
  await expect(archive).toHaveAttribute("data-on", "true");
  await archive.getByTestId("tool-source-switch-child:hub/archive").click();
  await expect(archive).toHaveAttribute("data-on", "false");
  await expect(archive).toContainText("parcheggiato");
  expect(posts).toEqual([{ gateway: "hub", child: "archive", parked: true }]);

  // The same row, with the same state, in Harness.
  await page.getByTestId("system-nav-harness").click();
  const same = page.locator('[data-testid="tool-source"][data-id="child:hub/archive"]');
  await expect(same).toHaveAttribute("data-on", "false");

  const video = page.video();
  await page.close();
  mkdirSync(VIDEO_DIR, { recursive: true });
  await video?.saveAs(join(VIDEO_DIR, "TOOLS-01.webm"));
});
