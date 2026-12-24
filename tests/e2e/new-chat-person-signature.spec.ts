/**
 * A NEW CHAT ASKS NOBODY FOR A SIGNATURE (PERSON-GESTURE-01).
 *
 * On 23/12 at 14:36 opening a chat flashed the offer to register the signing key in the desktop app. The last
 * autonomy chosen anywhere was «Libero»: the new chat inherited it, sent it to the server at its birth, the server
 * refused it (`person_only`: only the person frees a chat) and the refusal brought the offer. The chat then ran as
 * «Agisce». Here: the desktop shell, a server with no key that refuses «Libero», and a new chat.
 *
 * The refusal is played by a route: off macOS a test server with no key takes the interface mark alone.
 *
 * @covers PERSON-GESTURE-01
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { mockChatStream } from "./helpers/sse-helpers";

hermetic(test);

const FIRST_MESSAGE = "ciao, chat nuova";

/** The Mac app with no key registered, in front of a server that refuses to free a chat. Returns what it refused. */
async function macWithNoKey(page: Page): Promise<string[]> {
  await fakeTauriShell(page, () => (cmd: string) =>
    cmd === "person_key_status" ? { state: "missing", remedy: null, managed: false } : null);
  await page.route("**/api/person-key", (route) =>
    route.fulfill({ json: { enrolled: false, fingerprint: null, codeChannel: false, accepted: false } }));
  const refused: string[] = [];
  await page.route("**/api/topics/*", (route) => {
    const body = route.request().method() === "PATCH" ? (route.request().postDataJSON() as { autonomyLevel?: string }) : {};
    if (body.autonomyLevel !== "yolo") return route.fallback();
    refused.push(route.request().url());
    return route.fulfill({ status: 403, json: { error: "only the person", code: "person_only" } });
  });
  return refused;
}

const composerOf = (page: Page) => page.getByRole("textbox", { name: /Campo del messaggio per New Chat/ });

/** The composer names a policy only when the chat has one of its own, and offers no level to pick. */
async function expectNoLevelOfItsOwn(page: Page) {
  await expect(page.getByTestId("composer-permission-policy")).toHaveCount(0);
  await expect(page.getByTestId("composer-autonomy")).toHaveCount(0);
}

async function openNewChat(page: Page) {
  await goToApp(page);
  await page.keyboard.press("Escape");
  await page.getByTestId("pane-add-menu-trigger").first().click();
  await page.getByTestId("pane-add-menu").getByTestId("pane-add-menu-new-chat").click();
  await expect(composerOf(page)).toBeVisible({ timeout: 15_000 });
}

/** Sends the first message and waits for the chat the server made. Returns what it may do there. */
async function sendFirst(page: Page): Promise<{ level?: string; policy: string | null }> {
  await mockChatStream(page, { chunks: ["eccomi"], userMessage: FIRST_MESSAGE });
  const born = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/topics");
  const composer = composerOf(page);
  await composer.fill(FIRST_MESSAGE);
  await composer.press("Enter");
  const { id } = (await (await born).json()) as { id: string };
  await expect(page.getByText("eccomi").first()).toBeVisible({ timeout: 15_000 });
  const all = (await (await page.request.get("/api/topics")).json()) as { topics: Record<string, { autonomyLevel?: string; permissionPolicy?: string | null }> };
  return { level: all.topics[id]?.autonomyLevel, policy: all.topics[id]?.permissionPolicy ?? null };
}

test("a new chat after «Libero»: no refused write, no notice, and it follows the default policy", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("autonomy:last", "yolo"));
  const refused = await macWithNoKey(page);
  await openNewChat(page);
  await expectNoLevelOfItsOwn(page);
  const onServer = await sendFirst(page);
  await page.screenshot({ path: `test-results/visual-proof/new-chat-person-signature-${info.project.name}.png` });

  expect(refused, "nothing is sent to be refused").toEqual([]);
  await expect(page.getByTestId("person-key-notice"), "opening a chat asks nobody for a signature").toHaveCount(0);
  expect(onServer, "it follows the default, with nothing of its own").toEqual({ level: "auto-apply", policy: null });
  await expectNoLevelOfItsOwn(page);
});
