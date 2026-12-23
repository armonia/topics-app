import { expect, type Page } from "@playwright/test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type ChatPage } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_HOME } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { installCompactCli, installQueueTurnsCli, installSlowTurnCli } from "./helpers/fake-claude-cli";
import { VIDEO_ON } from "./video-evidence";

// Hermetic: this file starts from the globalSetup baseline, not from the state
// the previous specs left. See fixtures/hermetic.ts.
hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ timeout: 120_000 });

/**
 * Commands the composer answers ITSELF, and what reaches the CLI.
 *
 * Measured on 2026-10-03 against Claude Code 2.1.288, which Topics drives with
 * `--print`: `/resume`, `/export`, `/permissions`, `/vim` and fifteen more are
 * refused by the CLI in that mode («/X isn't available in this environment.»),
 * in English, shown as the agent's reply. Bare `/browser`, `/model`, `/effort`
 * and `/context`, picked from the menu, reached the model or printed a second
 * answer next to the control that already gives it. `/new` and `/reset` are
 * the CLI's aliases of `/clear` and reached it unconfirmed.
 *
 * WHAT THE FAKE CLI CAN AND CANNOT SHOW. `installQueueTurnsCli` writes down
 * every message the CLI is handed, so «nothing reached the CLI» is a fact read
 * from its log, and the last test proves the log is written at all. It cannot
 * show the real CLI's refusal text or what the model answers: those were
 * measured on the real CLI (see `shared/claude-cli-commands.json`), and
 * `slashCommandRouting.test.ts` holds the lists to them.
 *
 * @covers CMD-06, CMD-07, CMD-08, CMD-09, CMDUI-03, CMDUI-07
 */

const LOG = join(E2E_HOME, "fake-cli-slash-local.jsonl");
interface LogLine { event: string; text?: string }
const received = (): string[] => existsSync(LOG)
  ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean)
    .map((l) => JSON.parse(l) as LogLine).filter((l) => l.event === "received").map((l) => l.text ?? "")
  : [];

/** The answer of a typed command: the strip that carries the dismiss button. */
const result = (page: Page) => page.getByTestId("chat-command-result");

async function type(chatPage: ChatPage, page: Page, text: string) {
  await chatPage.messageInput.click();
  await chatPage.messageInput.fill(text);
  // Dismiss the `/` menu so Enter sends instead of picking a row.
  await page.keyboard.press("Escape");
  await chatPage.messageInput.press("Enter");
}

test.describe("slash commands answered in the composer", () => {
  let topicId: string;
  let topicName: string;
  let uninstall: (() => void) | null = null;

  test.beforeAll(async ({ request }) => {
    rmSync(LOG, { force: true });
    uninstall = installQueueTurnsCli(LOG);
    topicName = `slash-local-${Date.now()}`;
    topicId = (await createTopic(request, topicName, { provider: "claude-code" })).id;
  });

  test.afterAll(async ({ request }) => {
    uninstall?.();
    if (topicId) await deleteTopic(request, topicId);
  });

  test.beforeEach(async ({ page, request, chatPage }) => {
    await resetPaneStore(request, [topicId]);
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
  });

  test("/resume on a chat with no project says why in a card, is offered in the menu, and reaches nobody", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CMDUI-03" });
    await type(chatPage, page, "/resume");
    await expect(result(page)).toContainText("/resume elenca le sessioni Claude Code di un progetto", { timeout: 10_000 });
    // It is in the menu now, as the list of this project's sessions (CMDUI-03).
    await chatPage.messageInput.fill("/res");
    await expect(page.getByRole("option", { name: /\/resume/ })).toHaveCount(1);
    await page.keyboard.press("Escape");
    expect(received(), "the CLI was handed a command it can only refuse").toEqual([]);
  });

  test("/permissions opens the autonomy selector, /vim says it is the terminal's and offers one; nothing reaches the CLI", async ({ page, chatPage }) => {
    await type(chatPage, page, "/permissions");
    await expect(page.getByTestId("composer-autonomy-panel")).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await type(chatPage, page, "/vim");
    await expect(result(page)).toContainText(/\/vim è un comando del terminale/i, { timeout: 10_000 });
    await expect(result(page).getByTestId("chat-command-action")).toHaveText("Apri un terminale");
    expect(received()).toEqual([]);
  });

  test("/browser picked from the menu answers with its usage instead of reaching the model", async ({ page, chatPage }) => {
    await chatPage.messageInput.click();
    await chatPage.messageInput.fill("/brow");
    await page.getByRole("option", { name: /\/browser/ }).click();
    await expect(chatPage.messageInput).toHaveValue("/browser ");
    await chatPage.messageInput.press("Enter");
    await expect(result(page)).toContainText("/browser <indirizzo>", { timeout: 10_000 });
    expect(received()).toEqual([]);
  });

  test("bare /model opens the model picker, bare /effort the same profile panel, /context the inspector", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CMD-06" });
    await type(chatPage, page, "/model");
    await expect(page.getByTestId("session-profile-pill")).toHaveAttribute("aria-expanded", "true", { timeout: 15_000 });
    await page.keyboard.press("Escape");

    await type(chatPage, page, "/effort");
    await expect(page.getByTestId("session-profile-pill")).toHaveAttribute("aria-expanded", "true", { timeout: 10_000 });
    await expect(page.getByTestId("session-profile-section-effort")).toBeVisible();
    await page.keyboard.press("Escape");

    await type(chatPage, page, "/context");
    await expect(page.getByTestId("chat-input-context-ring")).toHaveAttribute("aria-expanded", "true", { timeout: 10_000 });
    await expect(page.locator('[data-popover="context-inspector"]').getByTestId("context-inspector")).toBeVisible({ timeout: 20_000 });
    // No second answer in a banner next to the control that gives it.
    await expect(result(page)).toHaveCount(0);
    expect(received()).toEqual([]);
  });

  test("/mcp opens the composer's Strumenti panel, /config and /settings the user menu", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "SETHOME-01" });
    // The fleet answered without mounting anything: what is under test is the door.
    await page.route("**/api/mcp/fleet**", async (route) => {
      if (route.request().method() !== "GET") { await route.fallback(); return; }
      await route.fulfill({ json: { enabled: true, mounted: true, mounting: false, servers: [] } });
    });
    await type(chatPage, page, "/mcp");
    const tools = page.getByTestId("home-panel-tools");
    await expect(tools).toBeVisible({ timeout: 10_000 });
    await expect(tools.getByTestId("mcp-fleet-panel")).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press("Escape");
    await expect(tools).toHaveCount(0);
    // Typed, so the focus goes back to the field it was typed in: given to the
    // «+», the next words went nowhere.
    await expect(chatPage.messageInput).toBeFocused();
    await page.keyboard.type("dopo");
    await expect(chatPage.messageInput).toHaveValue("dopo");
    await chatPage.messageInput.fill("");

    for (const typed of ["/config", "/settings"]) {
      await type(chatPage, page, typed);
      const menu = page.getByTestId("profile-menu");
      await expect(menu, typed).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    }
    await expect(result(page)).toHaveCount(0);
    expect(received(), "the CLI printed its own lists about a configuration Topics does not read").toEqual([]);
  });

  test("/usage and /cost open Claude Code's detail in the model chip's selector, where the plan is", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "SETHOME-01" });
    // Forwarded, the CLI answered with its own table, in English, as if it
    // were the agent's reply.
    const picker = page.getByTestId("session-profile-pill");
    for (const typed of ["/usage", "/cost"]) {
      await type(chatPage, page, typed);
      const selector = page.getByTestId("session-profile-panel");
      // Revision 2026-10-04 §5.1: a level of THIS composer's selector (on
      // Claude Code's detail where this server registers it), not a sheet.
      await expect(selector.getByTestId("ai-providers-settings"), typed).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId("home-panel-providers")).toHaveCount(0);
      const [p, c] = [await selector.boundingBox(), await picker.boundingBox()];
      expect(p && c, "panel and chip are laid out").toBeTruthy();
      expect(Math.abs(p!.y + p!.height - c!.y) < 40 || Math.abs(p!.y - (c!.y + c!.height)) < 40, `${typed}: hung from the chip`).toBe(true);
      // Back one level per Escape (detail, list, models), and the last closes.
      await expect(async () => {
        await page.keyboard.press("Escape");
        await expect(selector).toHaveCount(0, { timeout: 500 });
      }).toPass({ timeout: 10_000 });
      await expect(chatPage.messageInput, typed).toBeFocused();
    }
    await expect(result(page)).toHaveCount(0);
    expect(received(), "the CLI answered a question about the plan in English").toEqual([]);
  });

  test("/new asks the /clear confirmation and sends nothing to the CLI", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CMD-09" });
    await type(chatPage, page, "/new");
    const dialog = page.getByRole("dialog").filter({ hasText: "Svuoto la conversazione?" });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole("button", { name: /Annulla/ }).click();
    await expect(dialog).toHaveCount(0);
    expect(received()).toEqual([]);
  });

  test("/help opens the «/» menu, whole, and stays until it is closed", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CMDUI-07" });
    await type(chatPage, page, "/help");
    const menu = page.getByTestId("slash-menu");
    await expect(menu).toBeVisible({ timeout: 10_000 });
    await expect(menu.locator('[data-cmd="/compact"]')).toHaveCount(1);
    await expect(menu.locator('[role="group"][aria-label="Topics"]')).toHaveCount(1);
    await expect(result(page)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  });

  test("/project answers in Italian, without emoji", async ({ page, chatPage }) => {
    await type(chatPage, page, "/project");
    await expect(result(page)).toContainText("Nessun progetto collegato a questa chat.", { timeout: 10_000 });
    await expect(result(page)).not.toContainText(/No project bound|📍|🗂/);
  });

  test("/rewind on a chat without a project says why, in one sentence", async ({ page, chatPage }) => {
    await type(chatPage, page, "/rewind");
    await expect(result(page)).toContainText("questa chat non ha una cartella di progetto", { timeout: 10_000 });
    await expect(result(page)).not.toContainText("Impostazioni");
    await expect(result(page)).not.toContainText("not bound");
  });

  test("with arguments /mcp and /config travel to the CLI instead of opening a panel and dropping them", async ({ page, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "SETHOME-01" });
    // Placed after every test that asserts an empty log: this one fills it.
    for (const typed of ["/config set theme dark", "/mcp enable demo-server", "/usage oggi"]) {
      await type(chatPage, page, typed);
      await expect.poll(() => received().some((t) => t.includes(typed)), { timeout: 30_000, message: typed }).toBe(true);
    }
    await expect(page.getByTestId("profile-menu")).toHaveCount(0);
    await expect(page.getByTestId("home-panel-tools")).toHaveCount(0);
    await expect(page.getByTestId("home-panel-providers")).toHaveCount(0);
    await expect(page.getByTestId("ai-providers-settings")).toHaveCount(0);
  });

  test("an ordinary message still reaches the CLI: the log above is not empty by construction", async ({ page, chatPage }) => {
    await type(chatPage, page, "messaggio-normale-di-controllo");
    await expect.poll(() => received().some((t) => t.includes("messaggio-normale-di-controllo")), { timeout: 30_000 }).toBe(true);
  });
});

test.describe("on a provider that is not Claude Code, the names travel as typed", () => {
  // CMD-08: the refusals are Claude Code's. On an API engine a typed `/name`
  // is prose for the model, and gemini answers `/memory` itself. `/new`,
  // bare `/config` and bare `/usage` are Topics' own on every declared engine
  // (CMDUI-02, CMDUI-06), so they are not here; `/mcp` with an argument travels.
  // The bench has no OpenAI key, so what is asserted is the composer's side
  // only: the message is SENT, nothing answers it here and no /clear
  // confirmation opens.
  for (const text of ["/login", "/mcp show"]) {
    test(`${text} on an openai topic is sent, not answered or confirmed in the composer`, async ({ page, request, chatPage }) => {
      test.info().annotations.push({ type: "spec", description: "CMD-08" });
      const name = `slash-openai-${text.slice(1).replace(/\s+/g, "-")}-${Date.now()}`;
      const topic = await createTopic(request, name, { provider: "openai" });
      try {
        await resetPaneStore(request, [topic.id]);
        await goToApp(page);
        await page.keyboard.press("Escape");
        await openTopic(page, new RegExp(name));
        await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
        const posted = page.waitForRequest(
          (r) => r.method() === "POST" && new URL(r.url()).pathname === "/api/chat" && (r.postData() ?? "").includes(text),
          { timeout: 15_000 },
        );
        await type(chatPage, page, text);
        await posted;
        // The bubble draws the command as a chip, so its arguments follow it without a space.
        await expect(chatPage.messageList).toContainText(new RegExp(text.replace(/\s+/g, "\\s*")), { timeout: 15_000 });
        await expect(page.getByRole("dialog").filter({ hasText: "Svuoto la conversazione?" })).toHaveCount(0);
        await expect(result(page).filter({ hasText: /Claude Code/ })).toHaveCount(0);
        await expect(page.getByTestId("home-panel-tools")).toHaveCount(0);
        await expect(page.getByTestId("profile-menu")).toHaveCount(0);
      } finally {
        await deleteTopic(request, topic.id);
      }
    });
  }
});

test.describe("/compact says how it went", () => {
  test("on an empty session the failure the CLI gives is the result, and the notice closes", async ({ page, request, chatPage }) => {
    test.info().annotations.push({ type: "spec", description: "CMD-06" });
    const uninstall = installCompactCli();
    const name = `compact-fails-${Date.now()}`;
    const topic = await createTopic(request, name, { provider: "claude-code" });
    try {
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await page.keyboard.press("Escape");
      await openTopic(page, new RegExp(name));
      await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
      await type(chatPage, page, "/compact");
      // Asserted INSIDE the result strip: the CLI's message also lands in the
      // thread as an agent bubble, so a page-wide match proves nothing.
      await expect(result(page)).toHaveAttribute("data-result-type", "error", { timeout: 30_000 });
      await expect(result(page)).toContainText("Not enough messages to compact.");
      await expect(result(page)).not.toContainText(/in corso/);
    } finally {
      uninstall();
      await deleteTopic(request, topic.id);
    }
  });
});

test.describe("attaching during a turn", () => {
  test("«Allega un file» is enabled while the agent answers, and the file is attached", async ({ page, request, chatPage }) => {
    const uninstall = installSlowTurnCli();
    const name = `attach-turn-${Date.now()}`;
    const topic = await createTopic(request, name, { provider: "claude-code" });
    try {
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await page.keyboard.press("Escape");
      await openTopic(page, new RegExp(name));
      await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
      await chatPage.messageInput.fill("SLOW:20:allega");
      await chatPage.messageInput.press("Enter");
      await expect(page.getByText(/allega-02/)).toBeVisible({ timeout: 30_000 });
      await page.getByTestId("composer-add-menu").click();
      const attach = page.getByTestId("composer-attach-file");
      await expect(attach).toBeEnabled();
      const chooser = page.waitForEvent("filechooser");
      await attach.click();
      await (await chooser).setFiles({ name: "nota.txt", mimeType: "text/plain", buffer: Buffer.from("ciao") });
      await expect(page.getByTestId("composer-attachment")).toHaveCount(1);
      // Still the same turn: the attachment was taken while it ran.
      await expect(page.getByText(/allega-20/)).toHaveCount(0);
    } finally {
      uninstall();
      await deleteTopic(request, topic.id);
    }
  });
});
