/**
 * The Smoothness setting: shown with the shell's own value, written back to the
 * shell, absent where the shell cannot change the rate.
 *
 * @covers REFRESH-01
 */
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { hermetic } from "./fixtures/hermetic";
import { KEYS, mockSnapshot } from "./fixtures/model-panels-fleet";

hermetic(test);
test.use({ serviceWorkers: "block", locale: "it-IT" });

let topicId = "";
const topicName = "Preventivo sito";
test.beforeAll(async ({ request }) => {
  topicId = (await createTopic(request, topicName)).id;
});
test.afterAll(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId);
});

async function openEveryChat(page: Page, request: Parameters<typeof resetPaneStore>[0], saved: string | null) {
  await request.patch(`/api/topics/${topicId}`, { data: { provider: "claude-code", model: null, topicsRouting: true } });
  await resetPaneStore(request, [topicId]);
  await fakeTauriShell(page, (value) => {
    let mode = value;
    return (cmd: string, args?: unknown) => {
      if (cmd === "refresh_rate_get") return mode;
      if (cmd === "refresh_rate_set") {
        mode = String((args as { mode: string }).mode);
        document.documentElement.dataset.refreshRateWritten = mode;
      }
      return null;
    };
  }, saved);
  await mockSnapshot(page, KEYS);
  await goToApp(page);
  await page.keyboard.press("Escape");
  await openTopic(page, new RegExp(topicName));
  await page.getByTestId("session-profile-pill").click();
  await page.getByTestId("model-selector-panel").getByTestId("ai-selector-providers").click();
  await page.getByTestId("providers-level").getByTestId("provider-card-topics").getByTestId("provider-card-open").click();
  const section = page.getByTestId("provider-detail-every-chat");
  await section.scrollIntoViewIfNeeded();
  await expect(section).toBeVisible();
  return section;
}

for (const width of [375, 768, 1440, 3440]) {
  test(`the choice is written to the shell, at ${width}`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 1000 });
    const section = await openEveryChat(page, request, "auto");
    const choice = section.getByRole("combobox", { name: /Fluidità|Smoothness/ });
    await choice.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(choice).toContainText(/Automatica|Automatic/);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: join(process.env.SHOTS_DIR, `refresh-rate-${width}.png`) });
    await choice.click();
    await page.getByRole("option", { name: /^(Massima|Maximum)$/ }).click();
    await expect(choice).toContainText(/Massima|Maximum/);
    await expect(page.locator("html")).toHaveAttribute("data-refresh-rate-written", "max");
  });
}

test("a shell that cannot change the rate offers no choice", async ({ page, request }) => {
  const section = await openEveryChat(page, request, null);
  await expect(section).not.toContainText(/Fluidità|Smoothness/);
});
