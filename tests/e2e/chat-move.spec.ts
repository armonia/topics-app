/**
 * MOVING A CHAT (card 43ff321b): a chat opened by hand, dragged onto another chat
 * in the sidebar, shows nested under it; when its turn ends the chat above it
 * receives the result like a sub-agent's; detaching puts it back on its own
 * with every message; moved into another project it shows there.
 *
 * Real pieces: the sidebar drag, the chat menu, the move route, a turn of the
 * moved chat on the native runtime with a fake model, the parent's wake.
 *
 * @covers CHAT-MOVE-02
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures/chat.fixture";
import { hermetic } from "./fixtures/hermetic";
import { deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { projectRow } from "./helpers/project-row";
import { E2E_BASE, E2E_HOME } from "./helpers/test-server";
import { nativeRuntime, nativeTopic } from "./helpers/turn-end-sampler";
import { goToApp } from "./helpers";
import { installFakeAnthropic, startFakeAnthropic, type FakeAnthropic } from "./helpers/fake-anthropic-api";

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 150_000 });

let fake: FakeAnthropic | null = null;
let undoFake: (() => void) | null = null;
let workspace = "";
let projectDir = "";

test.beforeAll(async () => {
  fake = await startFakeAnthropic({ handdone: [{ text: "HAND-REPORT the build is green" }] });
  undoFake = installFakeAnthropic(E2E_HOME, fake.baseUrl);
  workspace = mkdtempSync(join(tmpdir(), "chat-move-"));
  // On macOS the temporary folder is reached through a link, and a project registered by its link keeps the folder's name.
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), "chat-move-project-")));
  expect(await nativeRuntime({ on: true, workspace })).toEqual({ ok: true, connected: true });
});

test.afterAll(async () => {
  await nativeRuntime({ on: false }).catch(() => {});
  undoFake?.();
  await fake?.close();
  for (const d of [workspace, projectDir]) if (d) rmSync(d, { recursive: true, force: true });
});

type ApiTopic = { id: string; name: string; sessionKey: string; adoptedBy?: string; subagentOf?: string; projectPath?: string };

async function topicOf(request: APIRequestContext, id: string): Promise<ApiTopic> {
  const res = await request.get(`${E2E_BASE}/api/topics/${id}`);
  return ((await res.json()) as { topic: ApiTopic }).topic;
}

async function messagesOf(request: APIRequestContext, id: string): Promise<Array<{ role: string; content: string }>> {
  const res = await request.get(`${E2E_BASE}/api/topics/${id}/messages`);
  const body = (await res.json()) as { messages?: Array<{ role: string; content: string }> } | Array<{ role: string; content: string }>;
  return Array.isArray(body) ? body : body.messages ?? [];
}

const row = (page: Page, name: string) => page.getByRole("treeitem", { name, exact: true });

async function menuOn(page: Page, name: string) {
  await row(page, name).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rinomina" })).toBeVisible();
}

test("a chat opened by hand: dragged under another, it reports to it, detaches whole, moves to a project", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-MOVE-02" });
  const parent = await nativeTopic(request, "E2E madre");
  const hand = await nativeTopic(request, "E2E a mano");
  await resetPaneStore(request, [parent.id, hand.id]);
  const parentKey = (await topicOf(request, parent.id)).sessionKey;
  // Registered before the window opens: the project the chat will move into.
  const projectName = `E2E progetto sposta ${Date.now()}`;
  const registered = await request.post(`${E2E_BASE}/api/projects`, { data: { name: projectName, path: projectDir } });
  expect(registered.ok(), await registered.text()).toBe(true);

  try {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await expect(row(page, parent.name)).toBeVisible({ timeout: 15_000 });
    await expect(row(page, hand.name)).toBeVisible();

    // 1. Dragged onto the middle of the other chat's row: it goes under it.
    const box = (await row(page, parent.name).boundingBox())!;
    await row(page, hand.name).dragTo(row(page, parent.name), { targetPosition: { x: box.width / 2, y: box.height / 2 } });
    await expect(page.getByText(`«${hand.name}» ora è sotto «${parent.name}»`)).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => (await topicOf(request, hand.id)).adoptedBy, { timeout: 10_000 }).toBe(parentKey);
    const toggle = row(page, parent.name).getByTestId("subagents-accordion");
    await expect(toggle, "the parent row offers no nested chat").toBeVisible({ timeout: 10_000 });
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    // Nested: one level deeper than its parent, right below it.
    await expect(row(page, hand.name)).toBeVisible();
    const indent = async (name: string) => (await row(page, name).evaluate((el) => parseFloat(getComputedStyle(el).marginLeft)));
    expect(await indent(hand.name)).toBeGreaterThan(await indent(parent.name));
    await page.screenshot({ path: test.info().outputPath("nested-1440.png") });

    // 2. Its turn ends: the chat above receives the result, as from a sub-agent.
    const sent = await request.post(`${E2E_BASE}/api/chat`, {
      data: { sessionKey: (await topicOf(request, hand.id)).sessionKey, messages: [{ role: "user", content: "SCEN:handdone is the build green?" }] },
    });
    expect(sent.ok(), await sent.text()).toBe(true);
    await sent.body();
    await expect.poll(async () => JSON.stringify(await messagesOf(request, parent.id)).includes("HAND-REPORT the build is green"), {
      timeout: 60_000, message: "the parent never received the moved chat's result",
    }).toBe(true);
    const before = await messagesOf(request, hand.id);
    expect(before.length).toBeGreaterThanOrEqual(14);

    // 3. Detached from the menu: on its own again, with every message.
    await menuOn(page, hand.name);
    await page.getByRole("menuitem", { name: "Stacca", exact: true }).click();
    await expect(page.getByText(`«${hand.name}» ora è da sola`)).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => (await topicOf(request, hand.id)).adoptedBy ?? null, { timeout: 10_000 }).toBeNull();
    expect((await messagesOf(request, hand.id)).map((m) => m.content)).toEqual(before.map((m) => m.content));
    await expect(row(page, hand.name)).toBeVisible();
    expect(await indent(hand.name)).toBe(await indent(parent.name));
    await page.screenshot({ path: test.info().outputPath("detached-1440.png") });

    // 4. Into another project: it shows there.
    await menuOn(page, hand.name);
    await page.getByRole("menuitem", { name: "Sposta" }).click();
    await page.getByRole("textbox", { name: "Cerca una chat o un progetto" }).fill(projectName.slice(0, 20));
    await page.getByTestId("chat-move-menu").getByRole("menuitem").filter({ hasText: /progetto sposta/ }).click();
    await expect(page.getByText(new RegExp(`«${hand.name}» ora è nel progetto`))).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => (await topicOf(request, hand.id)).projectPath, { timeout: 10_000 }).toContain("chat-move-project-");
    // The sidebar names a registered project by its name; the chat opens there and is listed under it.
    const project = projectRow(page, new RegExp(projectName));
    await expect(project, "the project the chat moved into is not in the sidebar").toBeVisible({ timeout: 15_000 });
    await expect(row(page, hand.name)).toBeVisible({ timeout: 15_000 });
    // Names share one column (LAYOUT-47): what says «inside» is the project's card, drawn around its rows.
    const card = page.locator("[data-project-shell]").filter({ has: page.locator('[data-testid^="project-toggle-"]').filter({ hasText: new RegExp(projectName) }) });
    await expect(card.getByRole("treeitem", { name: hand.name, exact: true }), "the chat is not in its project's card").toBeVisible();
    // The rows slide to their place (useSidebarRowFlip): measured together, until they stand still.
    await expect(async () => {
      const [projectBox, handBox, cardBox] = await Promise.all([project, row(page, hand.name), card].map(async (l) => (await l.boundingBox())!));
      expect(handBox!.y, "the chat is not listed under its new project").toBeGreaterThan(projectBox!.y);
      expect(handBox!.x, "the chat sticks out of its project's card").toBeGreaterThan(cardBox!.x);
      expect(handBox!.y + handBox!.height, "the chat hangs below its project's card").toBeLessThanOrEqual(cardBox!.y + cardBox!.height);
    }).toPass({ timeout: 5_000 });
    await page.screenshot({ path: test.info().outputPath("in-project-1440.png") });
  } finally {
    await deleteTopic(request, hand.id).catch(() => {});
    await deleteTopic(request, parent.id).catch(() => {});
  }
});

test("a list read before a move and arrived after it leaves the chat where it was moved", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "CHAT-MOVE-02" });
  const parent = await nativeTopic(request, "E2E madre");
  const hand = await nativeTopic(request, "E2E a mano");
  const witness = await nativeTopic(request, "E2E testimone");
  await resetPaneStore(request, [parent.id, hand.id, witness.id]);
  // The second reading (the one of the first open) is answered by the server at once and
  // travels slowly: it reaches the window after the move. The witness's name says it landed.
  const landed = "E2E lista arrivata";
  let readings = 0;
  let answered = () => {};
  const read = new Promise<void>((resolve) => { answered = resolve; });
  let deliver = () => {};
  const travelling = new Promise<void>((resolve) => { deliver = resolve; });
  await page.route((url) => url.pathname === "/api/topics" && url.search === "", async (route) => {
    if (route.request().method() !== "GET" || ++readings !== 2) return route.fallback();
    const response = await route.fetch();
    const list = (await response.json()) as { topics: Record<string, ApiTopic> };
    list.topics[witness.id]!.name = landed;
    answered();
    await travelling;
    await route.fulfill({ response, json: list });
  });

  try {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await expect(row(page, parent.name)).toBeVisible({ timeout: 15_000 });
    await read;
    const box = (await row(page, parent.name).boundingBox())!;
    await row(page, hand.name).dragTo(row(page, parent.name), { targetPosition: { x: box.width / 2, y: box.height / 2 } });
    const toggle = row(page, parent.name).getByTestId("subagents-accordion");
    await expect(toggle, "the move never reached the column").toBeVisible();
    deliver();
    await expect(row(page, landed), "the late list never landed").toBeVisible();
    await expect(toggle, "the late list put the chat back where it was").toBeVisible({ timeout: 1_000 });
  } finally {
    deliver();
    for (const t of [hand, parent, witness]) await deleteTopic(request, t.id).catch(() => {});
  }
});
