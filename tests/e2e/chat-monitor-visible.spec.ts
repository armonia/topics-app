/**
 * A MONITOR IS VISIBLE WHILE IT RUNS, AND ITS EVENT SAYS WHERE IT CAME FROM (BGVIS-06, MONITOR-03).
 *
 * Real server turns from a fake CLI (`helpers/fake-claude-monitor.ts`) that
 * prints what Claude Code 2.1.285 prints: a turn arms a Monitor and stays open;
 * the chat's background line names it as a Monitor, with its running time,
 * while that turn is open, well before the status poll's 15 s; the turn ends
 * and the line stays; the Monitor delivers an event (on the CLI's transcript
 * only, as the real CLI does) and the answer carries a banner naming that
 * Monitor and the event's text; the Monitor's stream ends, the answer to that
 * end says so with the Monitor's last event, and the line goes.
 *
 * The Monitor is armed mid-turn right after a status poll went out, so the
 * next poll is ~15 s away and the refresh `stream:start` triggers is long
 * done: only the `background:changed` push can name it within 5 s.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { installFakeCli } from "./helpers/fake-claude-cli";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_HOME } from "./helpers/test-server";
import { claudeProjectDirName } from "../../scripts/lib/usage/claude-transcript-path";
import { openChatWork, WORK_LINE } from "./helpers/chat-work";

/** The removal of the fake CLI the running test installed. */
let removeCli: (() => void) | null = null;
// allow-italian: the exact aria-label shipped in i18n-chat-it.ts.
const STOP = 'button[aria-label="Stop streaming"], button[aria-label="Ferma la risposta"]';
const SESSION_ID = "00000000-0000-4000-8000-0000000000b7";

/** Puts the fake CLI in front of the test server's; its switches live in `dir`, its transcript where the server looks for it. */
function installMonitorCli(dir: string, cwd: string): void {
  // The server finds the transcript under ITS home, from the cwd and session id of the CLI's init.
  const transcript = join(E2E_HOME, ".claude", "projects", claudeProjectDirName(cwd), `${SESSION_ID}.jsonl`);
  removeCli = installFakeCli(resolve(__dirname, "helpers/fake-claude-monitor.ts"), { MONWATCH_DIR: dir, MONWATCH_CWD: cwd, MONWATCH_TRANSCRIPT: transcript });
}

hermetic(test);

test.describe("a Monitor in the chat", () => {
  test.describe.configure({ timeout: 180_000 });

  let dir = "";
  test.afterEach(() => {
    removeCli?.();
    removeCli = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("the line names the Monitor during the turn that armed it and after, its event is shown as its own, and it goes when the Monitor ends", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "BGVIS-06" });
    dir = realpathSync(mkdtempSync(join(tmpdir(), "monwatch-")));
    const cwd = join(dir, "project");
    mkdirSync(cwd);
    installMonitorCli(dir, cwd);
    const topic = await createTopic(request, `monwatch-${Date.now()}`);
    try {
      await patchTopic(request, topic.id, { provider: "claude-code" });
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await page.keyboard.press("Escape");
      await openTopic(page, new RegExp(topic.name));
      await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

      // The turn opens and holds. Two status reads go out after the send: the
      // refresh its `stream:start` triggers (400 ms) and a 15 s poll, in either
      // order. After both, the next poll is at least ~14.5 s away, and nothing
      // but a push reads the status again: the Monitor is armed now.
      let statusReads = 0;
      page.on("request", (r) => { if (r.url().includes("/api/topics/streaming")) statusReads++; });
      await chatPage.sendMessage("monwatch-start");
      await expect(page.getByText("HOLDING").first()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(STOP).first()).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => statusReads, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
      writeFileSync(join(dir, "arm"), "");
      const line = page.locator(WORK_LINE);
      await expect(line).toContainText("MONWATCH-JOB", { timeout: 5_000 });
      const monitor = (await openChatWork(page)).locator('[data-testid="chat-work-wait"][data-type="monitor"]');
      // Named as a Monitor, while its turn is open, sooner than the 15 s poll.
      await expect(monitor).toContainText("MONWATCH-JOB", { timeout: 5_000 });
      await expect(page.getByText("ARMED").first()).toBeVisible({ timeout: 30_000 });
      await expect(monitor.getByRole("img", { name: /Monitor/ })).toHaveCount(1);
      await expect(monitor.getByTestId("chat-work-wait-time")).toHaveText(/^\s*\d+ (s|min)$/);
      await expect(page.locator(STOP).first()).toBeVisible();

      // The turn ends; the Monitor still runs.
      writeFileSync(join(dir, "release"), "");
      await expect(page.getByText("ARM-DONE").first()).toBeVisible({ timeout: 30_000 });
      await expect(page.locator(STOP)).toHaveCount(0, { timeout: 15_000 });
      await expect(monitor).toContainText("MONWATCH-JOB");

      // An event wakes the chat: the answer says it is that Monitor's event, with the event.
      writeFileSync(join(dir, "event"), "");
      await expect(page.getByText("GOT-EVENT").first()).toBeVisible({ timeout: 30_000 });
      const banner = page.locator('[data-testid="session-message"][data-what="notice"]');
      await expect(banner).toHaveCount(1, { timeout: 15_000 });
      await expect(banner).toContainText("MONWATCH-JOB");
      await expect(banner).toContainText("EVT-LINE-42 build step 3 ok");
      await expect(monitor).toContainText("MONWATCH-JOB");

      // The Monitor's stream ends: the answer says that Monitor ended, how, with its last event; the line goes.
      writeFileSync(join(dir, "end"), "");
      await expect(page.getByText("MON-ENDED").first()).toBeVisible({ timeout: 30_000 });
      const ended = banner.filter({ hasText: "stream ended" });
      await expect(ended).toHaveCount(1, { timeout: 15_000 });
      await expect(ended).toContainText("MONWATCH-JOB");
      await expect(ended).toContainText("EVT-LAST build done");
      await expect(banner).toHaveCount(2);
      // The panel this test opened stays, empty, with the way to close it: nothing is said to be going.
      await expect(monitor).toHaveCount(0, { timeout: 20_000 });
      await expect(line.locator("[data-loader-state]")).toHaveCount(0);
      await expect(line).not.toContainText("MONWATCH-JOB");
    } finally {
      await deleteTopic(request, topic.id).catch(() => {});
    }
  });
});
