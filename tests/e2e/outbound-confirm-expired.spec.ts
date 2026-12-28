import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { restartTestServer } from "./helpers/restart-test-server";
import { E2E_BASE } from "./helpers/test-server";
import { shoot } from "./helpers/visual-proof";
import { hermetic } from "./fixtures/hermetic";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);

/**
 * A SEND CONFIRMATION ALWAYS SAYS WHAT BECAME OF IT (card f64d631d).
 *
 * A Google confirmation is waiting and the server restarts: nothing is left to
 * click, the row says it expired and nothing went out, and "Richiedila" sends
 * the request to the agent. The agent here is the test: it calls the real
 * Google route as the tool would, a new form opens, and a free text in it stops
 * the send, which the row says. The provider is never reached.
 *
 * A behaviour: the video is the proof.
 *
 * @covers OUTBOUND-06
 */
test.use({ video: VIDEO_ON });

const TOOL = "mcp__topics__google_call";
const ENV_KEYS = ["TOPICS_GOOGLE_CLI", "TOPICS_GOOGLE_CONFIG_DIR", "TOPICS_GOOGLE_CLIENT_SECRET"] as const;

test.describe.serial("@nightly a Google confirmation whose turn died", () => {
  let topicId = "";
  let topicName = "";
  let sessionKey = "";
  let dir = "";
  const before = new Map<string, string | undefined>();

  test.beforeAll(async ({ request }) => {
    // The route asks only when Google is configured; the call is never run.
    dir = mkdtempSync(join(tmpdir(), "topics-e2e-google-"));
    mkdirSync(join(dir, "config"));
    writeFileSync(join(dir, "client.json"), JSON.stringify({ installed: { client_id: "e2e", client_secret: "e2e" } }));
    for (const key of ENV_KEYS) before.set(key, process.env[key]);
    process.env.TOPICS_GOOGLE_CLI = join(dir, "never-run");
    process.env.TOPICS_GOOGLE_CONFIG_DIR = join(dir, "config");
    process.env.TOPICS_GOOGLE_CLIENT_SECRET = join(dir, "client.json");

    topicName = `confirm-expired-${Date.now()}`;
    topicId = (await createTopic(request, topicName)).id;
    const res = await request.get(`${E2E_BASE}/api/topics`, { ignoreHTTPSErrors: true });
    const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
    expect(sessionKey, "the topic has a session key").toBeTruthy();
  });

  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // The specs that run next get a server without this Google.
    await restartTestServer();
    rmSync(dir, { recursive: true, force: true });
  });

  async function openChat(page: Page, chatPage: { messageInput: import("@playwright/test").Locator }) {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });
  }

  test("the restart closes it, Richiedila opens a new one, a free text sends nothing", async ({ page, chatPage, request }) => {
    test.setTimeout(240_000);
    await resetPaneStore(request, [topicId]);

    const oldId = "toolu_google_expired";
    const question = "Creo un evento in calendario. Confermi?";
    await seedMessage(request, { sessionKey, role: "user", content: "crea l'evento di domani" });
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "Chiedo conferma:",
      toolCalls: [{
        id: oldId,
        name: TOOL,
        args: { service: "calendar", resource: "events", method: "insert" },
        status: "waiting_for_input",
        startedAt: Date.now() - 5_000,
        userInputSchema: {
          kind: "questions",
          questions: [{ question, header: "Google", confirmation: true, options: [{ label: "Conferma" }, { label: "Annulla" }], multiSelect: false }],
        },
      }],
    });

    await openChat(page, chatPage);
    await expect(page.getByTestId(`tool-input-form-${oldId}`)).toBeVisible({ timeout: 15_000 });

    await restartTestServer();
    const expired = page.getByTestId(`send-outcome-${oldId}`);
    // The boot sweep may still be running when the server starts answering.
    await expect(async () => {
      await openChat(page, chatPage);
      await expect(expired).toContainText("Scaduta, non è partito niente", { timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
    await expect(page.getByTestId(`tool-input-form-${oldId}`), "nothing left to click").toHaveCount(0);

    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await shoot(page, `confirm-expired-${scheme}`, expired, () => openChat(page, chatPage));
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByTestId(`send-ask-again-${oldId}`).click();
    await expect.poll(async () => {
      const res = await request.get(`${E2E_BASE}/api/history/${encodeURIComponent(sessionKey)}`, { ignoreHTTPSErrors: true });
      const { messages } = (await res.json()) as { messages: Array<{ role: string; content: string }> };
      const at = messages.findIndex((m) => m.role === "user" && m.content.includes("è scaduta"));
      return at >= 0 && messages.slice(at + 1).some((m) => m.role === "assistant" && m.content.trim().length > 0);
    }, { message: "the request reached the agent and it replied", timeout: 30_000 }).toBe(true);

    // The agent's side: the call again, as the tool makes it, leg after leg.
    const newId = "toolu_google_again";
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "La richiedo:",
      toolCalls: [{ id: newId, name: TOOL, args: { service: "calendar", resource: "events", method: "insert" }, status: "running", startedAt: Date.now() }],
    });
    let stop = false;
    const tool = (async () => {
      let hold: string | undefined;
      for (let legs = 0; legs < 200 && !stop; legs++) {
        const r = await request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(sessionKey)}/outbound/google`, {
          data: { service: "calendar", resource: "events", method: "insert", body: { summary: "Domani" }, legMs: 800, ...(hold ? { hold } : {}) },
          ignoreHTTPSErrors: true,
          timeout: 60_000,
        });
        const body = (await r.json()) as { pending?: boolean; hold?: string };
        if (!body.pending) return JSON.stringify(body);
        hold = body.hold;
      }
      return "no answer";
    })();

    try {
      const form = page.getByTestId(`tool-input-form-${newId}`);
      await expect(async () => {
        await openChat(page, chatPage);
        await expect(form).toBeVisible({ timeout: 5_000 });
      }).toPass({ timeout: 60_000 });
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await shoot(page, `confirm-form-${scheme}`, form.getByTestId("ask-other"), () => openChat(page, chatPage));
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await form.getByTestId("ask-other").locator("input").first().check();
      await form.getByTestId("ask-other-input-0").fill("spostalo alle 15");
      await form.getByTestId("ask-submit").click();

      const reply = await tool;
      expect(reply).toContain("spostalo alle 15");
      expect(reply).toContain("\"refused\":true");

      const notSent = page.getByTestId(`send-outcome-${newId}`);
      await expect(notSent).toContainText("Non è partito niente", { timeout: 15_000 });
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await shoot(page, `confirm-not-sent-${scheme}`, notSent, () => openChat(page, chatPage));
      }
    } finally {
      stop = true;
    }
  });
});
