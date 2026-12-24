import { mkdirSync } from "fs";
import { expect, type APIRequestContext } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { seedMessage } from "./helpers/seed-messages";
import { E2E_BASE } from "./helpers/test-server";
import { boardIdFor, ensureBoardProject } from "./helpers/board-project";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * "An option that approves cards names them before the click" (card be52a064).
 *
 * An `ask_user_question` option may carry `approve_task_ids`: picking it writes the person's ok on
 * those cards and starts their land. Under the option the panel lists each card with its title and
 * a link to it, before anything is picked. A card of another board is listed as one the click will
 * not approve, without its title. The server side of the same check is unit-tested in
 * server/routes/chat-card-approval.test.ts.
 */

const API = `${E2E_BASE}/api`;
const REPO = canonicalTmpDir("e2e-ask-approves");
const BOARD = boardIdFor(REPO);
const OTHER_REPO = canonicalTmpDir("e2e-ask-approves-other");
const OTHER_BOARD = boardIdFor(OTHER_REPO);

const T_ONE = "Rifare la pagina dei prezzi";
const T_TWO = "Correggere il menu su telefono";
const T_OTHER = "Card segreta di un'altra board";

async function createCard(request: APIRequestContext, board: string, text: string): Promise<string> {
  const res = await request.post(`${API}/boards/${board}/tasks`, { data: { text, status: "review" } });
  expect(res.ok(), `card "${text}" created`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

test.describe.serial("Le card che un'opzione approva si vedono prima del clic", () => {
  test.setTimeout(120_000);
  let topicId = "";
  let topicName = "";
  let sessionKey = "";
  const cards: Record<string, string> = {};

  test.beforeAll(async ({ request }) => {
    mkdirSync(REPO, { recursive: true });
    mkdirSync(OTHER_REPO, { recursive: true });
    topicName = `ask-approves-${Date.now()}`;
    topicId = (await createTopic(request, topicName, { projectPath: REPO })).id;
    const res = await request.get(`${API}/topics`, { ignoreHTTPSErrors: true });
    const { topics } = (await res.json()) as { topics: Record<string, { id: string; sessionKey: string }> };
    sessionKey = Object.values(topics).find((t) => t.id === topicId)?.sessionKey ?? "";
    expect(sessionKey, "the topic needs a session key").toBeTruthy();
    await ensureBoardProject(request, BOARD);
    await ensureBoardProject(request, OTHER_BOARD);
    cards.one = await createCard(request, BOARD, T_ONE);
    cards.two = await createCard(request, BOARD, T_TWO);
    cards.other = await createCard(request, OTHER_BOARD, T_OTHER);
  });

  test.afterAll(async ({ request }) => {
    for (const [board, id] of [[BOARD, cards.one], [BOARD, cards.two], [OTHER_BOARD, cards.other]] as const) {
      if (id) await request.delete(`${API}/boards/${board}/tasks/${id}`).catch(() => {});
    }
    if (topicId) await deleteTopic(request, topicId);
    removeTmpDir(REPO);
    removeTmpDir(OTHER_REPO);
  });

  test("sotto «Sì, prosegui» i titoli delle card e il link, nessuna opzione scelta", async ({ page, chatPage, request }) => {
    test.info().annotations.push({ type: "spec", description: "LAND-24" });
    await resetPaneStore(request, [topicId]);
    const toolCallId = "toolu_ask_approves";
    const question = "Le mando su main?";
    const options = [
      { label: "Sì, prosegui", approve_task_ids: [cards.one, cards.two, cards.other] },
      { label: "Non ancora" },
    ];
    const questions = [{ question, header: "Review", options, multiSelect: false }];
    await seedMessage(request, {
      sessionKey,
      role: "assistant",
      content: "Le consegne sono pronte.",
      toolCalls: [{
        id: toolCallId,
        name: "mcp__topics__ask_user_question",
        args: { questions },
        status: "waiting_for_input",
        startedAt: Date.now() - 2_000,
        userInputSchema: { kind: "questions", questions },
      }],
    });

    // The chat lives inside its project, not as a loose row of the sidebar: the permalink opens it.
    await goToApp(page);
    await page.goto(`/topic/${topicId}`);
    await chatPage.messageInput.waitFor({ state: "visible", timeout: 15_000 });

    const form = page.locator(`[data-testid="tool-input-form-${toolCallId}"]`);
    await expect(form).toBeVisible({ timeout: 15_000 });
    // One list, under the option that carries the ids; the "no" option names nothing.
    const list = form.getByTestId("ask-approves");
    await expect(list).toHaveCount(1);
    const listed = list.getByTestId("ask-approves-card");
    await expect(listed).toHaveCount(3, { timeout: 10_000 });

    // The two cards of the chat's board, by title, each linking to the card.
    for (const [id, title] of [[cards.one, T_ONE], [cards.two, T_TWO]] as const) {
      const row = list.locator(`[data-task-id="${id}"]`);
      await expect(row).toHaveAttribute("data-verdict", "approvable");
      await expect(row.getByRole("link", { name: title })).toHaveAttribute("href", `/task/${id}`);
    }
    // The card of another board: flagged as not approved by the click, and its title not shown.
    const foreign = list.locator(`[data-task-id="${cards.other}"]`);
    await expect(foreign).toHaveAttribute("data-verdict", "other_project");
    await expect(foreign).not.toContainText(T_OTHER);

    // All of it BEFORE the click: nothing is picked yet.
    await expect(form.locator('input[type="radio"]:checked')).toHaveCount(0);
  });
});
