/**
 * The before/after clip of a real turn for THINK-07 and CHAT-LIVEBAR-01:
 *  - the reasoning is open while the model thinks, and still open once the turn is over;
 *  - while the turn runs, its status line (elapsed, tokens) is on screen: under the
 *    live bubble, or, when the reader scrolled away from it, in the dock above the composer.
 *
 * Recorded with video on: the clip is the evidence the card asks for.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { E2E_HOME } from "./helpers/test-server";
import { nativeRuntime, nativeTopic, openChat } from "./helpers/turn-end-sampler";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants
// these four widths committed as the visual proof of the chat surfaces this card touched.
const SHOTS = "test-results/visual-proof";
const PROOF_WIDTHS = [375, 768, 1440, 3440] as const;

hermetic(test);
test.use({ video: "on", viewport: { width: 1280, height: 800 } });

const REASONING = Array.from({ length: 30 }, (_, i) => `Step ${i + 1}: weigh the next part of the question.`).join("\n");
const ANSWER = "LIVE-EVIDENCE the answer, after a long reasoning.";

const SCRIPTS: Record<string, FakeRound[]> = {
  live: [{ thinking: REASONING, afterThinkingMs: 4_000, text: ANSWER, holdMs: 8_000 }],
};

let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
let workspace = "";

test.describe("a running turn keeps its reasoning and its status line in sight", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async () => {
    fake = await startFakeAnthropic(SCRIPTS);
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "live-turn-evidence-"));
    expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    await nativeRuntime({ on: false }).catch(() => {});
    undoFake?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  test("reasoning open during and after, status line always on screen while it runs", async ({ page, request, chatPage }, info) => {
    info.annotations.push({ type: "spec", description: "THINK-07" }, { type: "spec", description: "CHAT-LIVEBAR-01" });
    const topic = await nativeTopic(request, "live-turn-evidence");
    await openChat(page, topic.name);
    await chatPage.sendMessage("SCEN:live go");

    // Thinking: the body is open and readable, and the turn's status line is in view.
    const body = page.getByTestId("reasoning-body").last();
    await expect(body).toContainText("Step 1", { timeout: 15_000 });
    const liveRow = page.locator('[data-testid="message-meta-row"][data-live="true"]');
    const dock = page.getByTestId("live-turn-dock");
    await expect(liveRow.or(dock).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath("1-thinking.png") });

    // Scrolled up, away from the live bubble: the status line moves to the dock.
    await page.getByTestId("chat-message").first().scrollIntoViewIfNeeded();
    await page.mouse.move(640, 300);
    await page.mouse.wheel(0, -2_000);
    await expect(liveRow.or(dock).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath("2-scrolled-away.png") });

    // The turn is over: the reasoning is still open, nobody clicked it.
    await expect(page.getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("chat-streaming-indicator")).toHaveCount(0, { timeout: 30_000 });
    await expect(dock).toHaveCount(0);
    await expect(page.getByTestId("reasoning-body").last()).toContainText("Step 30");
    await page.screenshot({ path: info.outputPath("3-after.png") });

    // The finished turn, reasoning still open, at the four widths of the visual proof.
    for (const width of PROOF_WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByTestId("reasoning-body").last()).toContainText("Step 30");
      await page.screenshot({ path: `${SHOTS}/live-turn-${width}.png` });
    }
  });
});
