/**
 * OPENING A CARD FROM ITS CHAT BRINGS THE TAB ON THAT CHAT (Attilio, 15/12:
 * "the tabs used to follow the cards, now they don't").
 *
 * A card row nested under its chat in the sidebar opens the card on the board
 * AND leaves the focus on the chat tab that owns it. The board drawer's own
 * opening is a different gesture and stays as it is (board-card-vs-session).
 *
 * @covers LAYOUT-43
 */
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { canonicalTmpRoot, removeTmpDir } from "./helpers/file-project";
import { goToApp } from "./helpers";
import { videoAt } from "./video-evidence";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";

hermetic(test);
const VIEWPORT = { width: 1440, height: 900 };
test.use({ viewport: VIEWPORT, video: videoAt("on", VIEWPORT) });
test.describe.configure({ timeout: 90_000 });

const STAMP = Date.now();
const PROJECT_PATH = `${canonicalTmpRoot()}/e2e-card-follows-chat-${STAMP}`;
const beat = (ms: number) => (process.env.E2E_EVIDENCE === "1" ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

test("clicking a card under its chat puts the tab on that chat", async ({ page, request }) => {
  mkdirSync(PROJECT_PATH, { recursive: true });
  const projectId = boardIdFor(PROJECT_PATH);
  const chat = await createTopic(request, `E2E chat card ${STAMP}`);
  const other = await createTopic(request, `E2E altra chat ${STAMP}`);
  let cardId: string | null = null;
  try {
    await resetPaneStore(request, [chat.id, other.id]);
    await ensureBoardProject(request, projectId);
    const res = await request.post(`${E2E_BASE}/api/boards/${projectId}/tasks`, {
      data: { text: `E2E card seguita ${STAMP}`, status: "review", originTopicId: chat.id },
    });
    expect(res.status(), await res.text()).toBe(201);
    cardId = ((await res.json()) as { id: string }).id;

    await goToApp(page);
    await page.keyboard.press("Escape");
    const tab = (name: string) => page.locator('[role="tab"][data-pane-id]', { hasText: name });
    // Start on the OTHER chat, so the focus has somewhere to come from.
    await tab(other.name).click();
    await expect(tab(other.name)).toHaveAttribute("data-active", "true");
    await beat(1500);

    await page.getByRole("treeitem", { name: chat.name, exact: true }).getByTestId("subagents-accordion").click();
    await beat(1200);
    await page.getByTestId("topic-card-row").click();

    await expect(tab(chat.name), "the tab follows the card to its chat").toHaveAttribute("data-active", "true", { timeout: 15_000 });
    await expect(tab(other.name)).not.toHaveAttribute("data-active", "true");
    await beat(2500);
  } finally {
    if (cardId) await deleteTask(request, projectId, cardId).catch(() => {});
    await deleteTopic(request, other.id).catch(() => {});
    await deleteTopic(request, chat.id).catch(() => {});
    removeTmpDir(PROJECT_PATH);
    const video = page.video();
    await page.close();
    // The file is there once the recording is over, not when the page closes; a machine that records none has no file.
    await video?.saveAs(test.info().outputPath("card-follows-chat.webm")).catch(() => {});
  }
});
