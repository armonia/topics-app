/**
 * A command that has not started says which command it is, and the line about
 * the turn's activity never contradicts it, a server restart included.
 *
 * The turns are REAL server turns on the native runtime with a real shell; only
 * the model is fake (`helpers/fake-anthropic-api.ts`). Phone width: it is where
 * the report came from.
 *
 * @covers CHAT-NTOOL-10, CHAT-NETERR-01
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { restartTestServer } from "./helpers/restart-test-server";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic, type FakeRound } from "./helpers/fake-anthropic-api";
import { noticeDetail, openNotices } from "./helpers/system-notice";

const SCRIPTS: Record<string, FakeRound[]> = {
  // One character of the input every second or so: for about ten seconds the
  // call is announced and its command has not reached anybody yet.
  unwritten: [{ tools: [{ name: "bash", argStreamMs: 24_000, input: { command: "echo ready" } }] }],
  // Two calls in one round: the second waits for the first.
  queued: [{ tools: [
    { name: "bash", input: { command: "sleep 8; echo first" } },
    { name: "bash", input: { command: "echo second" } },
  ] }],
  across: [{ tools: [
    { name: "bash", input: { command: "sleep 30; echo first" } },
    { name: "bash", input: { command: "echo second" } },
  ] }],
};

let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
let workspace = "";

async function nativeRuntime(body: { on: boolean; workspace?: string }): Promise<unknown> {
  const res = await fetch(`${E2E_BASE}/api/test/native-runtime`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function start(page: Page, request: APIRequestContext, scen: string): Promise<string> {
  const topic = await createTopic(request, `queued-${scen}-${Date.now()}`);
  await patchTopic(request, topic.id, { provider: "topics" });
  await resetPaneStore(request, [topic.id]);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`/tab/chat/${topic.id}`);
  const input = page.getByRole("textbox", { name: /Campo del messaggio|Message input for/ });
  await input.fill(`SCEN:${scen} go`);
  await input.press("Enter");
  // On a phone the conversation list can cover the chat: its own row puts it away.
  const listRow = page.getByText(topic.name, { exact: true }).first();
  if (await listRow.isVisible()) await listRow.click();
  return topic.id;
}

const rows = (page: Page) => page.locator('[data-testid^="tool-call-row-"]');
/** The "Running: …" text, wherever the turn's line is drawn (under the bubble or docked). */
const activity = (page: Page) => page.locator('[data-testid="turn-running-tool"]:visible');

hermetic(test);

test.describe("a command that has not started", () => {
  test.describe.configure({ timeout: 90_000 });

  test.beforeAll(async () => {
    fake = await startFakeAnthropic(SCRIPTS);
    undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
    workspace = mkdtempSync(join(tmpdir(), "queued-command-"));
    expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
  });
  test.afterAll(async () => {
    await nativeRuntime({ on: false }).catch(() => {});
    undoFake?.();
    await fake?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  test("with no command yet, says it is being written and names no running tool", async ({ page, request }, testInfo) => {
    const topicId = await start(page, request, "unwritten");
    const row = rows(page).first();
    await expect(row).toHaveAttribute("data-status", "pending", { timeout: 20_000 });
    await expect(page.locator('[data-testid="chat-streaming-indicator"]:visible, [data-testid="live-turn-dock-indicator"]:visible').first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("unwritten-375.png") });
    await expect(row.getByTestId("tool-queued")).toHaveAttribute("data-phase", "writing");
    // The name is read whole: there is nothing beside it to make room for.
    expect(await row.getByTestId("tool-call-name").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(activity(page)).toHaveCount(0);
    await deleteTopic(request, topicId).catch(() => {});
  });

  test("queued behind another, shows its command while the activity line names the one running", async ({ page, request }, testInfo) => {
    const topicId = await start(page, request, "queued");
    await expect(rows(page)).toHaveCount(2, { timeout: 20_000 });
    const second = rows(page).nth(1);
    await expect(rows(page).first()).toHaveAttribute("data-status", "running", { timeout: 10_000 });
    await expect(second).toHaveAttribute("data-status", "pending");
    await expect(activity(page).first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("queued-375.png") });
    await expect(second).toContainText("echo second");
    await expect(second.getByTestId("tool-queued")).toHaveAttribute("data-phase", "queued");
    // The line says what the running one does, in words (CHAT-DOING-01): its first piece waits.
    await expect(activity(page).first()).toHaveText("Aspetta un momento");
    await deleteTopic(request, topicId).catch(() => {});
  });

  test("through a server restart one notice speaks, then the rows say what is really happening @nightly", async ({ page, request }, testInfo) => {
    const topicId = await start(page, request, "across");
    await expect(rows(page)).toHaveCount(2, { timeout: 20_000 });
    await expect(rows(page).first()).toHaveAttribute("data-status", "running", { timeout: 10_000 });
    const restart = restartTestServer({ downtimeMs: 7_000 });
    // While it is down: the connection notice, and no second one about the network.
    // The line says what happens; since when is in the box a press opens (LAYOUT-49).
    await expect(page.getByTestId("ws-connection-status")).toBeVisible({ timeout: 20_000 });
    await openNotices(page);
    await expect(noticeDetail(page, "link").getByText(/scollegato da [3-9]/)).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: testInfo.outputPath("during-restart-375.png") });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
    await expect(page.getByTestId("no-reply-banner")).toHaveCount(0);
    await restart;
    // Still the same two calls, the second one behind the first until it ends.
    await expect(rows(page)).toHaveCount(2, { timeout: 20_000 });
    await expect(rows(page).nth(1)).toContainText("echo second");
    await expect(page.locator('[data-testid="chat-message"], p').filter({ hasText: "FINE-across" }).first()).toBeVisible({ timeout: 40_000 });
    await expect(page.locator('[data-testid="tool-queued"]')).toHaveCount(0);
    await expect(activity(page)).toHaveCount(0);
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("after-restart-375.png") });
    await deleteTopic(request, topicId).catch(() => {});
  });
});
