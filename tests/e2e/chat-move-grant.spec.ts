/**
 * THE MOVE PERMISSION SWITCH (card 76f72581): a person turns it on from the chat
 * menu; the route then reads granted:true and the chat's agent can move a chat
 * that is not its own with the move_chat route; with the switch off the same
 * move is refused with 403.
 *
 * @covers CHAT-MOVE-02
 */
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE, daemonAuthHeaders } from "./helpers/test-server";
import { nativeTopic } from "./helpers/turn-end-sampler";
import { goToApp } from "./helpers";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 }, video: VIDEO_ON });

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });

test("the chat menu switch gives and takes back the move permission", async ({ page, request }) => {
  const coordinator = await nativeTopic(request, "E2E coordinatrice");
  const other = await nativeTopic(request, "E2E non sua");
  await resetPaneStore(request, [coordinator.id, other.id]);
  const info = async (id: string) => ((await (await request.get(`${E2E_BASE}/api/topics/${id}`)).json()) as { topic: { sessionKey: string; adoptedBy?: string } }).topic;
  const key = (await info(coordinator.id)).sessionKey;
  const grant = () => request.get(`${E2E_BASE}/api/sessions/${encodeURIComponent(key)}/move-grant`).then((r) => r.json() as Promise<{ granted: boolean }>);
  // What the move_chat tool sends: the agent credential and its own session.
  const agentMove = () => request.post(`${E2E_BASE}/api/sessions/${encodeURIComponent(key)}/move-chat`, {
    headers: daemonAuthHeaders(),
    data: { topicId: other.id, parent: key },
  });

  try {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await expect(row(page, coordinator.name)).toBeVisible({ timeout: 15_000 });
    expect((await grant()).granted).toBe(false);
    expect((await agentMove()).status(), "no permission yet").toBe(403);

    await row(page, coordinator.name).click({ button: "right" });
    const toggle = page.getByTestId("move-grant-switch");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect.poll(async () => (await grant()).granted).toBe(true);
    expect((await agentMove()).status()).toBe(200);
    await expect.poll(async () => (await info(other.id)).adoptedBy).toBe(key);

    await toggle.click();
    await expect.poll(async () => (await grant()).granted).toBe(false);
    await request.post(`${E2E_BASE}/api/topics/${other.id}/move`, { headers: { "X-Topics-Action-Origin": "interface" }, data: { parent: null } });
    expect((await agentMove()).status(), "switched off again").toBe(403);
  } finally {
    await deleteTopic(request, other.id).catch(() => {});
    await deleteTopic(request, coordinator.id).catch(() => {});
  }
});

test("a failed read or save of the move permission is said in a notice", async ({ page, request }) => {
  const chat = await nativeTopic(request, "E2E permesso errore");
  await resetPaneStore(request, [chat.id]);
  const grantUrl = /\/api\/sessions\/[^/]+\/move-grant$/;
  try {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await expect(row(page, chat.name)).toBeVisible({ timeout: 15_000 });

    // The read fails: no switch, and the person is told why.
    await page.route(grantUrl, (route) => route.abort());
    await row(page, chat.name).click({ button: "right" });
    await expect(page.getByText(/Non riesco a leggere il permesso di spostamento/)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("move-grant-switch")).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The read works, the save fails: the switch goes back and the person is told.
    await page.unroute(grantUrl);
    await page.route(grantUrl, (route) => (route.request().method() === "PUT" ? route.abort() : route.continue()));
    await row(page, chat.name).click({ button: "right" });
    const toggle = page.getByTestId("move-grant-switch");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(page.getByText(/Non riesco a salvare il permesso di spostamento/)).toBeVisible({ timeout: 10_000 });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
  } finally {
    await deleteTopic(request, chat.id).catch(() => {});
  }
});
