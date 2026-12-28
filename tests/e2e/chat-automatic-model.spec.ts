/**
 * A chat on Automatic whose work grew: the next turn starts on the most capable
 * model and the composer chip says so. Real server turns on the native runtime,
 * only the model is fake. The other triggers and the choice by hand are held on
 * both servers by `tests/contract/automatic-model.test.ts`.
 *
 * Screens at the four widths, light and dark, for the visual proof.
 *
 * @covers MSEL-15
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";
import { DESKTOP, shoot } from "./helpers/visual-proof";

hermetic(test);

let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
let topicId = "";

async function nativeRuntime(on: boolean): Promise<void> {
  await fetch(`${E2E_BASE}/api/test/native-runtime`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }) });
}

test.beforeAll(async () => {
  fake = await startFakeAnthropic({ grown: [{ text: "I read the whole report.", inputTokens: 70_000 }] });
  undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
  await nativeRuntime(true);
});

test.afterAll(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId);
  await nativeRuntime(false);
  undoFake?.();
  await fake?.close();
});

test("the chip names the model Automatic moved the chat up to", async ({ page, request }) => {
  const name = `automatic-model-${Date.now()}`;
  const topic = await createTopic(request, name);
  topicId = topic.id;
  // The Topics engine, and no model: Automatic.
  await patchTopic(request, topic.id, { provider: "topics" });
  const { sessionKey } = (await (await request.get(`${E2E_BASE}/api/topics/${topic.id}`)).json()).topic;
  await resetPaneStore(request, [topic.id]);

  const send = async (content: string) => {
    const res = await request.post(`${E2E_BASE}/api/chat`, { data: { sessionKey, messages: [{ role: "user", content }] } });
    expect(res.ok()).toBe(true);
    await res.text();
  };
  const modelAsked = (scen: string) => String(fake!.requests.find((r) => r.scen === scen && r.toolNames.length > 0)?.body.model);

  await send("SCEN:grown");
  await page.setViewportSize(DESKTOP);
  await goToApp(page);
  await page.keyboard.press("Escape");
  await openTopic(page, new RegExp(name));
  const chip = page.getByTestId("session-profile-pill-label").first();
  await expect(chip).not.toContainText("·");

  await send("SCEN:next");
  expect(modelAsked("grown")).toContain("sonnet");
  expect(modelAsked("next")).toContain("opus");
  await expect(chip).toHaveText(/^Automati(c|co) · Opus /);

  const reopen = async () => {
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(name));
  };
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await shoot(page, `automatic-model-${scheme}`, chip, reopen);
  }
});
