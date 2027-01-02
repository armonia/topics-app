/**
 * @covers CHAT-FIELD-02
 * The session controls live in the composer card, on the row under the words (they had a
 * low bar of their own outside it, card 067a1f5b), and the card ends close to the
 * window's bottom.
 */
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { unfoldProfile } from "./helpers/profile-panel";
import { clickModel, modelDoor } from "./helpers/chat-work";

hermetic(test);

test.describe("composer controls bar", () => {
  let topicId = "";
  const topicName = `controls-bar-${Date.now()}`;

  test.beforeAll(async ({ request }) => {
    topicId = (await createTopic(request, topicName)).id;
  });
  test.afterAll(async ({ request }) => {
    if (topicId) await deleteTopic(request, topicId);
  });
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, [topicId]);
  });

  test("the controls in the card, nothing under it, and the usual model only in the «+»", async ({ page }) => {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    const card = page.getByTestId("composer-card");
    // First open on this device: the empty chat takes its centre when its history answers.
    await expect(page.getByTestId("chat-input-area")).toHaveAttribute("data-composer-centered", "true");
    await expect(page.getByTestId("composer-controls")).toHaveCount(0);
    const [cardBox, area] = [await card.boundingBox(), await page.getByTestId("chat-input-area").boundingBox()];
    expect(cardBox && area).toBeTruthy();
    // The band under the field was 50px, then 44 with the low bar: now only the form's margin.
    expect(area!.y + area!.height - (cardBox!.y + cardBox!.height)).toBeLessThanOrEqual(12);
    // A chat on its default profile has nothing to say about the model before sending.
    await expect(page.getByTestId("session-profile-pill")).toBeHidden();
    await modelDoor(page).click();
    await expect(page.getByTestId("composer-model-said")).toHaveText(/\S/);
  });

  test("no tier in the snapshot: no effort on the pill, none pressed in the panel", async ({ page }) => {
    // Strip every effortTier so the chat cannot resolve one from the provider.
    type Snap = { providers?: Array<Record<string, unknown>> };
    const withoutTier = (snapshot: Snap): Snap => ({
      ...snapshot,
      providers: (snapshot.providers ?? []).map((p) => ({ ...p, effortTier: null })),
    });
    await page.route("**/api/providers/snapshot", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: withoutTier((await response.json()) as Snap) });
    });
    await page.routeWebSocket(/\/ws(?:\?|$)/, (socket: WebSocketRoute) => {
      const server = socket.connectToServer();
      server.onMessage((message) => {
        if (typeof message === "string" && message.includes('"providers:snapshot"')) {
          const frame = JSON.parse(message) as { snapshot?: Snap };
          if (frame.snapshot) frame.snapshot = withoutTier(frame.snapshot);
          socket.send(JSON.stringify(frame));
        } else socket.send(message);
      });
      socket.onMessage((message) => server.send(message));
    });
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    // The AUTO chip is gone with the effort pill: with no tier and no override
    // there is no effort to state, so the pill says nothing and no tier is pressed.
    const pill = page.getByTestId("composer-row").getByTestId("session-profile-pill");
    await expect(pill.getByTestId("session-profile-pill-effort")).toHaveCount(0);
    await clickModel(page);
    await unfoldProfile(page);
    const effort = page.getByTestId("session-profile-panel").getByTestId("session-profile-section-effort");
    await expect(effort).toBeVisible();
    await expect(effort.locator('[aria-pressed="true"]')).toHaveCount(0);
  });
});
