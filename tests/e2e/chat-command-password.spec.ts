/**
 * THE PASSWORD OF A RUN, IN THE CHAT (CHAT-RUN-06): Run on a `sudo` command
 * draws the field inside the run; a wrong password is asked again, the right
 * one ends with exit 0, Cancel says what happened, a guest gets nothing, and
 * the password is nowhere in the server's data.
 *
 * The bench server is not root and no real password exists, so `sudo` is the
 * stand-in of `tests/fixtures/fake-sudo`: it asks `SUDO_ASKPASS` as sudo does.
 * The real one was tried by hand (see the card).
 *
 * A behaviour in time, so the video is the proof: `video: "on"`.
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { readdirSync, readFileSync, realpathSync } from "fs";
import { join } from "path";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE, E2E_DATA_DIR, E2E_TUNNEL_BASE } from "./helpers/test-server";
import { daOspite, ospite } from "./helpers/ospite";
import { hermetic } from "./fixtures/hermetic";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 90_000, mode: "serial" });

const SUDO = join(realpathSync(join(__dirname, "..", "fixtures", "fake-sudo")), "sudo");
const RIGHT = "Fake-Sudo_Right-42";
const WRONG = "Wrong-Guess_17";
const OK = `${SUDO} echo granted-to-you`;
const REFUSED = `echo before-asking; ${SUDO} echo never-printed`;
const REPLY = ["Serve il permesso di amministratore:", "```bash", OK, "```", "E questo:", "```bash", REFUSED, "```"].join("\n");

const block = (page: Page, command: string): Locator =>
  page.locator(".code-block-wrapper").filter({ has: page.locator("pre", { hasText: command }) });
const runOf = (b: Locator) => b.locator('[data-testid="command-run"]');
/** Run, then the second step `sudo` asks for (CHAT-RUN-02). */
async function run(b: Locator): Promise<void> {
  await b.locator('[data-testid="code-run"]').click();
  await b.locator('[data-testid="command-run-confirm-run"]').click();
}

/** Every file under `dir`, as text: the database, its journal, the logs. */
function everything(dir: string): string {
  return readdirSync(dir, { withFileTypes: true }).map((e) => {
    try {
      return e.isDirectory() ? everything(join(dir, e.name)) : e.isFile() ? readFileSync(join(dir, e.name), "latin1") : "";
    } catch { return ""; }
  }).join("\n");
}

test.describe("The password of a run", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";

  test.beforeAll(async ({ request }) => {
    topicName = `cmd-pass-${Date.now()}`;
    const topic = await createTopic(request, topicName);
    topicId = topic.id;
    sessionKey = `topic:${topic.id.slice(0, 8)}`;
    await seedMessage(request, { sessionKey, role: "assistant", content: REPLY });
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });

  test("wrong, asked again, right, exit 0; Cancel says so; the password is nowhere", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-RUN-06" });
    await resetPaneStore(request, [topicId]);
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));
    const ok = block(page, OK);
    await expect(ok.locator('[data-testid="code-run"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="command-run-password"]')).toHaveCount(0);

    await run(ok);
    const field = runOf(ok).locator('[data-testid="command-run-password"]');
    await expect(field).toBeVisible({ timeout: 10_000 });
    await expect(runOf(ok).locator('[data-testid="command-run-outcome"]')).toHaveText(/aspetta la password|waiting for the password/i);
    await expect(field.locator('[data-testid="command-run-password-command"]')).toContainText("echo granted-to-you");
    const input = field.locator('[data-testid="command-run-password-input"]');
    await expect(input).toHaveAttribute("type", "password");
    await expect(input).toBeFocused();

    await input.fill(WRONG);
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(field.locator('[data-testid="command-run-password-error"]')).toHaveText(/Password sbagliata, riprova|Wrong password, try again/, { timeout: 10_000 });

    await input.fill(RIGHT);
    await field.locator('[data-testid="command-run-password-confirm"]').click();
    await expect(runOf(ok)).toHaveAttribute("data-status", "done", { timeout: 15_000 });
    await expect(runOf(ok).locator('[data-testid="command-run-outcome"]')).toHaveText("exit 0");
    await expect(runOf(ok).locator('[data-testid="command-run-output"]')).toContainText("granted-to-you");
    await expect(field).toHaveCount(0);

    const refused = block(page, REFUSED);
    await run(refused);
    const second = runOf(refused).locator('[data-testid="command-run-password"]');
    await expect(second).toBeVisible({ timeout: 10_000 });
    await second.locator('[data-testid="command-run-password-input"]').press("Escape");
    await expect(runOf(refused)).toHaveAttribute("data-status", "cancelled", { timeout: 15_000 });
    await expect(runOf(refused).locator('[data-testid="command-run-outcome"]')).toHaveText(/Annullato: password non inserita|Cancelled: no password entered/);
    await expect(runOf(refused).locator('[data-testid="command-run-output"]')).toContainText("before-asking");
    await expect(runOf(refused).locator('[data-testid="command-run-output"]')).not.toContainText("never-printed");

    const data = everything(E2E_DATA_DIR);
    expect(data).toContain("granted-to-you");
    expect(data).not.toContain(RIGHT);
    expect(data).not.toContain(WRONG);
  });

  test("a guest the chat is shared with sees no field and cannot answer", async ({ page, request, browser }) => {
    test.info().annotations.push({ type: "spec", description: "CHAT-RUN-06" });
    const { cookie, deviceId } = await ospite(request, `cmd-pass-guest-${Date.now()}`);
    await request.post(`${E2E_BASE}/api/auth/shares`, {
      data: { subjectType: "device", subjectId: deviceId, resourceType: "topic", resourceId: topicId },
    });

    // The owner's run is waiting.
    await resetPaneStore(request, [topicId]);
    await goToApp(page);
    await openTopic(page, new RegExp(topicName));
    const ok = block(page, OK);
    await runOf(ok).locator('[data-testid="command-run-rerun"]').click();
    await ok.locator('[data-testid="command-run-confirm-run"]').click();
    await expect(runOf(ok).locator('[data-testid="command-run-password"]')).toBeVisible({ timeout: 10_000 });

    const path = `/api/sessions/${encodeURIComponent(sessionKey)}/command-runs`;
    const listed = await request.get(`${E2E_TUNNEL_BASE}${path}?messageId=x`, { headers: daOspite(cookie) });
    expect(listed.status()).toBe(403);
    const answered = await request.post(`${E2E_TUNNEL_BASE}${path}/any/password`, {
      headers: { ...daOspite(cookie), "X-Topics-Action-Origin": "interface" },
      data: { promptId: "x", password: WRONG },
    });
    expect(answered.status()).toBe(403);

    // And the guest's own window: the shared chat is in its list, no run and no field.
    const context = await browser.newContext();
    const [name, value] = cookie.split("=");
    await context.addCookies([{ name: name!, value: value!, url: E2E_TUNNEL_BASE }]);
    const guest = await context.newPage();
    await guest.goto(`${E2E_TUNNEL_BASE}/`);
    await guest.getByText(topicName).first().click();
    await expect(guest.getByText(/Sola lettura|Read only/i)).toBeVisible({ timeout: 15_000 });
    await expect(guest.locator('[data-testid="command-run-password"]')).toHaveCount(0);
    await expect(guest.locator('[data-testid="code-run"]')).toHaveCount(0);
    await context.close();

    await runOf(ok).locator('[data-testid="command-run-stop"]').click();
    await expect(runOf(ok)).toHaveAttribute("data-status", "stopped", { timeout: 15_000 });
  });
});
