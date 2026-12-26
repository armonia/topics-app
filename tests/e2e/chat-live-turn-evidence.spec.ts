/**
 * The before/after clip of a real turn for THINK-07 and CHAT-LIVEBAR-01:
 *  - the reasoning is open while the model thinks, and still open once the turn is over;
 *  - while the turn runs, its status line (elapsed, tokens) is on screen: under the
 *    live bubble, or, when the reader scrolled away from it, in the dock above the composer.
 *
 *  - what an agent wrote into the chat (a message from another session, a sub-agent's
 *    report) is drawn as markdown: headings, lists, code, not raw text.
 *
 * Recorded with video on: the clip is the evidence the card asks for.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { nativeRuntime, nativeTopic, openChat } from "./helpers/turn-end-sampler";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";
import { videoIfAllowed } from "./helpers/recording";

// Uploaded by the CI as `visual-proof-shots-<shard>`: the design-system gate wants
// these four widths committed as the visual proof of the chat surfaces this card touched.
const SHOTS = "test-results/visual-proof";
const PROOF_WIDTHS = [375, 768, 1440, 3440] as const;

hermetic(test);
test.use({ video: videoIfAllowed("on"), viewport: { width: 1280, height: 800 } });

const REASONING = Array.from({ length: 30 }, (_, i) => `Step ${i + 1}: weigh the next part of the question.`).join("\n");
const ANSWER = "LIVE-EVIDENCE the answer, after a long reasoning.";

// What an agent writes: a heading, a list, inline and fenced code. Raw, it shows the
// hashes, the dashes and the backticks; drawn, it shows a title, bullets and a code box.
const AGENT_MD = [
  "## Report from the scout",
  "",
  "- **three** files read",
  "- one call site in `MessageList.tsx`",
  "",
  "```ts",
  "const dock = liveTurnDock(messages);",
  "```",
].join("\n");

const SCRIPTS: Record<string, FakeRound[]> = {
  live: [{ thinking: REASONING, afterThinkingMs: 4_000, text: ANSWER, holdMs: 8_000 }],
};

/**
 * The seeded transcript, then what agents wrote into it: a message from another session
 * and a sub-agent's report, each answered, as a real chat has them.
 */
async function agentTopic(request: APIRequestContext, name: string) {
  const topic = await nativeTopic(request, name);
  const row = (data: Record<string, unknown>) => request.post(`${E2E_BASE}/api/test/topics/${topic.id}/session-row`, { data });
  await row({ role: "user", content: AGENT_MD, blocks: [{ kind: "agent-message" }] });
  await row({ role: "assistant", content: "Noted, the dock is the next step." });
  await row({
    role: "user",
    // What the wake sends the model; the row draws the card, not this text. An empty row is never drawn.
    content: "Sub-agent Scout finished.",
    blocks: [{ kind: "subagent-result", results: [{ agentId: "scout-1", name: "Scout", turn: 1, status: "completed", partial: false, text: AGENT_MD }] }],
  });
  await row({ role: "assistant", content: "The scout agrees." });
  return topic;
}

/** Both agent rows drawn as markdown and on screen, with the list settled (no skeleton). */
async function showAgentRows(page: Page) {
  await expect(page.getByTestId("chat-skeleton")).toHaveCount(0);
  const agentMessage = page.getByTestId("agent-message").last();
  await expect(agentMessage.locator("h2")).toContainText("Report from the scout");
  await expect(agentMessage.locator("li")).toHaveCount(2);
  await expect(agentMessage.locator("pre")).toContainText("liveTurnDock");
  const report = page.getByTestId("sub-agent-result").last();
  await expect(report.locator("h2")).toContainText("Report from the scout");
  await expect(report.locator("li")).toHaveCount(2);
  await expect(agentMessage).toBeInViewport();
  await expect(report).toBeInViewport();
}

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

  test("an agent's message and a sub-agent's report are drawn as markdown", async ({ page, request }, info) => {
    info.annotations.push({ type: "spec", description: "CHAT-AGENTMSG-01" });
    const topic = await agentTopic(request, "agent-markdown");
    await openChat(page, topic.name);
    await showAgentRows(page);
    await page.screenshot({ path: info.outputPath("0-agent-message.png") });
    for (const width of PROOF_WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByTestId("agent-message").last().locator("h2")).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/agent-message-${width}.png` });
    }
  });

  test("reasoning open during and after, status line always on screen while it runs", async ({ page, request, chatPage }, info) => {
    info.annotations.push({ type: "spec", description: "THINK-07" }, { type: "spec", description: "CHAT-LIVEBAR-01" });
    const topic = await agentTopic(request, "live-turn-evidence");
    await openChat(page, topic.name);
    await showAgentRows(page);
    await chatPage.sendMessage("SCEN:live go");

    // Thinking: the body is open and readable, and the turn's status line is in view.
    const body = page.getByTestId("reasoning-body").last();
    await expect(body).toContainText("Step 1", { timeout: 15_000 });
    const liveRow = page.locator('[data-testid="message-meta-row"][data-live="true"]');
    const dock = page.getByTestId("live-turn-dock");
    await expect(liveRow.or(dock).first()).toBeVisible();
    await page.screenshot({ path: info.outputPath("1-thinking.png") });

    // Scrolled up, away from the live bubble: the status line moves to the dock.
    // The wheel scrolls the box under the pointer. A fixed point landed now on a seed
    // message, now on the reasoning body, a scroll box of its own: there it scrolled the
    // body and the list stayed at the bottom, so the green runs never left the bubble.
    // The prompt has no scroll box. The whole reasoning first: while it grows, the pinned
    // list moves the prompt between the hover and the wheel. A short scroll: the turn's
    // own reasoning, text aligned left, is what passes under the dock.
    await expect(body).toContainText("Step 30", { timeout: 15_000 });
    await page.getByTestId("chat-message").filter({ hasText: "SCEN:live go" }).hover();
    await page.mouse.wheel(0, -700);
    await expect(dock).toBeVisible();
    // Its numbers are in sight with no pointer on them: opacity 1, not the hover reveal.
    await page.mouse.move(0, 0);
    await expect(dock.getByTestId("turn-loader-numbers")).toHaveCSS("opacity", "1");
    await expect(dock.getByTestId("turn-timer")).toBeVisible();
    // The dock is a band across the column: the transcript passes under it whole, so
    // no line shows its end with its first words hidden behind the status line.
    const band = await dock.boundingBox();
    const column = await page.getByTestId("chat-input-area").boundingBox();
    // Within a scrollbar's width: the transcript's scroller may draw one, the composer does not.
    expect(band && column && band.width >= column.width - 20).toBe(true);
    await expect(dock.getByTestId("live-turn-dock-band")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await page.screenshot({ path: info.outputPath("2-scrolled-away.png") });

    // The turn ends while the reader is away, and the dock goes with it.
    await expect(dock).toHaveCount(0, { timeout: 30_000 });
    // Back to the turn. The list is virtualized, 400 px of overscan: from the top the
    // finished turn is not in the DOM, and the page's only copy of the answer is the
    // topic preview in the sidebar, so the answer is looked for in the transcript.
    await page.getByTestId("scroll-to-bottom").click();
    await expect(page.getByTestId("message-content-assistant").getByText(ANSWER)).toBeVisible();
    await expect(page.getByTestId("chat-streaming-indicator")).toHaveCount(0);
    // The turn is over: the reasoning is still open, nobody clicked it.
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
