/**
 * The screens whose words changed with the no-English and words-standard pass,
 * in Italian, at the four widths, light and dark (visual-proof.json).
 *
 * @covers I18N-06
 */
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures/browser-v2.fixture";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore, waitForTopicVisible } from "./helpers/api-fixtures";
import { seedMessage } from "./helpers/seed-messages";
import { shoot } from "./helpers/visual-proof";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);
test.use({ locale: "it-IT" });

const DIFF = "Ecco la modifica:\n\nsrc/app.ts\n<<<<<<< SEARCH\nold code here\n=======\nnew code here\n>>>>>>> REPLACE";

/** Light first, then dark: the four widths of each. */
async function shootBoth(page: Page, name: string, target: Locator, reopen: () => Promise<void>) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await shoot(page, `italian-${name}-${scheme}`, target, reopen);
  }
}

let topicId = "";
let topicName = "";

test.beforeAll(async ({ request }) => {
  topicName = `parole-${Date.now()}`;
  const topic = await createTopic(request, topicName);
  topicId = topic.id;
  const sessionKey = `topic:${topicId.slice(0, 8)}`;
  await seedMessage(request, { sessionKey, role: "user", content: "Sistema il codice", id: `${topicId}-u1`, parentId: null, sortOrder: 1000 });
  await seedMessage(request, { sessionKey, role: "assistant", content: DIFF, id: `${topicId}-a1`, parentId: `${topicId}-u1`, sortOrder: 1001 });
});

test.afterAll(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId);
});

test.beforeEach(async ({ request }) => {
  await resetPaneStore(request, [topicId]);
});

/** The roster of windows with one more, as if another window held the space. */
async function declareOtherWindow(page: Page, other: Record<string, unknown>): Promise<void> {
  await page.routeWebSocket(/ws/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((msg) => {
      if (typeof msg === "string" && msg.includes('"presence:windows"')) {
        const roster = JSON.parse(msg) as { windows?: unknown[] };
        ws.send(JSON.stringify({ ...roster, windows: [...(roster.windows ?? []), other] }));
        return;
      }
      ws.send(msg);
    });
    ws.onMessage((msg) => server.send(msg));
  });
}

const composer = (page: Page) => page.getByRole("textbox", { name: /Campo del messaggio/ }).first();

async function openChat(page: Page) {
  await goToApp(page);
  await openTopic(page, new RegExp(topicName));
  await expect(composer(page)).toBeVisible({ timeout: 15_000 });
}

test("the edit card, the slash menu and the drop area", async ({ page }) => {
  test.setTimeout(240_000);
  await openChat(page);

  const apply = page.getByRole("button", { name: "Applica", exact: true }).first();
  await shootBoth(page, "edit", apply, () => openChat(page));

  const menu = page.getByRole("listbox", { name: "Comandi" }).or(page.getByRole("listbox")).first();
  const openMenu = async () => {
    if (!(await composer(page).isVisible())) await openChat(page);
    await composer(page).fill("");
    await composer(page).pressSequentially("/");
  };
  await openMenu();
  await shootBoth(page, "slash", menu, openMenu);
  await composer(page).fill("");

  const overlay = page.getByText("Trascina qui i file");
  const dragOver = async () => {
    if (!(await composer(page).isVisible())) await openChat(page);
    await page.locator('[role="log"]').first().evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["x"], "nota.txt", { type: "text/plain" }));
      el.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: data }));
      el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data }));
    });
  };
  await dragOver();
  await shootBoth(page, "drop", overlay, dragOver);
});

test("the context inspector, with its warnings and the envelope open", async ({ page }) => {
  test.setTimeout(240_000);
  await page.route(/\/api\/context\/analyze/, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const block = json.sources.find((s: { id: string }) => s.id === "synthetic:reply-shape");
    // Heavy enough to be one the server would warn about.
    block.tokens = 12_000;
    // The two warnings in the server's own English, as `assemble` writes them: the screen says them itself.
    const warnings = [
      { type: "budget", detail: "Context usage is at 85% of budget (170000 / 200000 tokens)" },
      { type: "large-source", detail: `"${block.label}" is very large (${block.tokens} tokens)` },
    ];
    await route.fulfill({ response, json: { ...json, totalTokens: 170_000, budgetLimit: 200_000, budgetPercent: 85, warnings } });
  });
  const open = async () => {
    await openChat(page);
    await page.getByTestId("chat-input-context-ring").first().click();
    await expect(page.getByTestId("context-inspector")).toBeVisible({ timeout: 15_000 });
  };
  const openWarnings = async () => {
    if (!(await page.getByTestId("context-inspector").isVisible())) await open();
    const list = page.getByTestId("context-warnings");
    if (!(await list.getByText("Forma della risposta").isVisible())) await list.getByRole("button").click();
    await expect(list.getByText("Contesto: 85% del budget")).toBeVisible();
    await expect(list).not.toContainText("very large");
  };
  await open();
  await openWarnings();
  await shootBoth(page, "warnings", page.getByTestId("context-warnings"), openWarnings);
  // The whole window, with the names of the blocks: none of them in the server's words.
  const inspector = page.getByTestId("context-inspector");
  await expect(inspector).not.toContainText(/Reply shape|Open questions|Output language|Topic switching/);

  const tab = page.getByRole("button", { name: /^Cronologia \(/ });
  const openEnvelope = async () => {
    if (!(await page.getByTestId("context-inspector").isVisible())) await open();
    const details = page.getByTestId("envelope-details");
    if (!(await details.evaluate((el) => (el as HTMLDetailsElement).open))) await details.locator("summary").click();
  };
  await openEnvelope();
  await shootBoth(page, "envelope", tab, openEnvelope);
});

test("the project picker of a new card", async ({ page }) => {
  test.setTimeout(240_000);
  const option = page.getByText("Automatico", { exact: true }).first();
  const card = page.getByTestId("board-task-composer");
  const open = async () => {
    // The board stays open from one width to the next: it is opened only when it is not there.
    if (!(await card.isVisible())) {
      await page.goto("/");
      if (!(await card.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false))) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByTestId("new-tab-button").first().click();
        await page.getByTestId("new-tab-create-board").click();
      }
    }
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.locator("textarea").click();
    const chip = page.getByTestId("composer-project-chip");
    await expect.poll(async () => (await chip.boundingBox())?.height ?? 0, { timeout: 5_000 }).toBeGreaterThan(10);
    if (!(await option.isVisible())) await chip.click();
  };
  await open();
  await shootBoth(page, "picker", option, open);
});

test("the panel of a space shown in another window", async ({ page, request }) => {
  test.setTimeout(240_000);
  const other = await createTopic(request, `altrove-${Date.now()}`);
  try {
    await resetPaneStore(request, [topicId, other.id]);
    await goToApp(page);
    await declareOtherWindow(page, {
      windowId: "e2e-words-window", clientId: "e2e-w1", windowLabel: "space-e2e", detached: true,
      spaceId: "space:default", topicIds: [topicId, other.id], tabs: [{ id: topicId, type: "chat" }],
    });
    const reload = async () => {
      await page.reload();
      await expect(page.getByTestId("space-elsewhere")).toBeVisible({ timeout: 15_000 });
    };
    await reload();
    await shootBoth(page, "elsewhere", page.getByTestId("space-elsewhere"), reload);
  } finally {
    await deleteTopic(request, other.id);
  }
});

test("the reload acknowledgement", async ({ page }) => {
  test.setTimeout(240_000);
  await goToApp(page);
  const reload = async () => {
    await page.evaluate(() => sessionStorage.setItem("topics:reloaded", "1"));
    await page.reload();
    await expect(page.getByText("Ricaricata")).toBeVisible({ timeout: 15_000 });
  };
  await reload();
  // The toast leaves on its own: one shot per width, each after its own reload.
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [1440, 3440, 768, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : width === 3440 ? 1440 : 900 });
      await reload();
      await page.screenshot({ path: `test-results/visual-proof/italian-reloaded-${scheme}-${width}.png` });
    }
  }
});

test("the invitation to be notified", async ({ page }) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => "default" });
  });
  await page.route(/\/api\/chat$/, (route) => route.request().method() !== "POST" ? route.fallback() : route.fulfill({
    status: 200, headers: { "Content-Type": "text/event-stream" },
    body: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Fatto." } }] })}\n\ndata: [DONE]\n\n`,
  }));
  const send = async () => {
    await openChat(page);
    await composer(page).fill("Avvisami quando hai finito");
    await composer(page).press("Control+Enter");
    await expect(page.getByTestId("push-enroll-prompt")).toBeVisible({ timeout: 15_000 });
  };
  await send();
  await shootBoth(page, "push", page.getByTestId("push-enroll-prompt"), send);
});

test("the hint while choosing an element of a page", async ({ page, browserProcessPageV2, request }) => {
  test.setTimeout(240_000);
  await browserProcessPageV2.mockBrowserWs({ framesPerSecond: 15 });
  await browserProcessPageV2.mockWebrtcPeer();
  await browserProcessPageV2.mockBrowserContexts([]);
  await browserProcessPageV2.mockRemoteBrowserPane({ connected: true, url: "https://example.com", title: "Example", hasScreenshot: true });
  const topic = await createTopic(request, `elemento-${Date.now()}`);
  try {
    const open = async () => {
      await goToApp(page);
      await waitForTopicVisible(page, topic.id);
      await page.evaluate((id) => window.dispatchEvent(new CustomEvent("browser:open-and-navigate", { detail: { topicId: id, url: "https://example.com" } })), topic.id);
      await expect(page.getByTestId("browser-webrtc-video")).toBeVisible({ timeout: 15_000 });
      await page.keyboard.press("Meta+Shift+E");
    };
    await open();
    await shootBoth(page, "element", page.getByTestId("browser-select-element-overlay"), async () => {
      if (!(await page.getByTestId("browser-webrtc-video").isVisible())) await open();
      else await page.keyboard.press("Meta+Shift+E");
    });
  } finally {
    await deleteTopic(request, topic.id);
  }
});

test("the deck of questions above the composer", async ({ page, request }) => {
  test.setTimeout(240_000);
  const full = await (await request.get(`/api/topics/${topicId}`)).json();
  const questions = `/api/sessions/${encodeURIComponent(full.sessionKey ?? full.topic?.sessionKey)}/open-questions`;
  const asked = await request.post(questions, {
    data: { class: "decision", question: "Tengo la vecchia interfaccia?", options: [{ label: "Sì" }, { label: "No" }] },
  });
  expect(asked.status()).toBe(201);
  const deck = page.getByTestId("questions-deck");
  const open = async () => {
    await openChat(page);
    await expect(deck).toBeVisible({ timeout: 15_000 });
  };
  try {
    await open();
    await shootBoth(page, "questions", deck, open);
  } finally {
    for (const q of (await (await request.get(questions)).json()).questions ?? []) await request.delete(`${questions}/${q.id}`);
  }
});
