/**
 * @covers COMPOSER-BAR-01
 * Card 067a1f5b: the session controls sit in a low bar OUTSIDE (below) the composer
 * card, and the form keeps an 8px margin, so the card ends close to the window bottom.
 */
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { unfoldProfile } from "./helpers/profile-panel";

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

  test("controls sit OUTSIDE the card in a low band, the profile pill in it", async ({ page }) => {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(topicName));
    const card = page.getByTestId("composer-card");
    const bar = page.getByTestId("composer-controls");
    await expect(bar).toBeVisible();
    // First open on this device: the empty chat takes its centre when its history answers.
    await expect(page.getByTestId("chat-input-area")).toHaveAttribute("data-composer-centered", "true");
    const [cardBox, barBox, area] = [
      await card.boundingBox(),
      await bar.boundingBox(),
      await page.getByTestId("chat-input-area").boundingBox(),
    ];
    expect(cardBox && barBox && area).toBeTruthy();
    // The bar is below the card's border, not inside it.
    expect(barBox!.y).toBeGreaterThanOrEqual(cardBox!.y + cardBox!.height - 0.5);
    // The band under the field was 50px (12 margin + 6 padding + 32 bar); now lower.
    const band = area!.y + area!.height - (cardBox!.y + cardBox!.height);
    expect(band).toBeLessThanOrEqual(44);
    // The session profile pill (card 2e4d42e3) replaced the effort pill: a chat
    // that follows its default profile names only the model, no effort badge.
    await expect(bar.getByTestId("session-profile-pill")).toBeVisible();
    await expect(bar.getByTestId("session-profile-pill-effort")).toHaveCount(0);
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
    const pill = page.getByTestId("composer-controls").getByTestId("session-profile-pill");
    await expect(pill).toBeVisible();
    await expect(pill.getByTestId("session-profile-pill-effort")).toHaveCount(0);
    await pill.click();
    await unfoldProfile(page);
    const effort = page.getByTestId("session-profile-panel").getByTestId("session-profile-section-effort");
    await expect(effort).toBeVisible();
    await expect(effort.locator('[aria-pressed="true"]')).toHaveCount(0);
  });
});
