/**
 * board-card-bar.spec.ts: the acceptance bar of a card is read and written in
 * its drawer, between the description and the steps.
 *
 * It records video because writing is a behaviour: the field is empty, the
 * person types, the card is opened again and the text is there.
 *
 * @covers KANBAN-134
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { projectIdForPath } from "../../shared/board";

hermetic(test);
test.use({ video: "on", viewport: { width: 1440, height: 900 } });

// Unique in the parent folder: the board shows the last one, and a demo must
// read like a real board.
const projectRoot = canonicalTmpDir("e2e-card-bar");
const projectPath = `${projectRoot}/Amministrazione`;
const projectId = projectIdForPath(projectPath);
const tasks: string[] = [];
let topicId: string | null = null;

const BAR = "bun test invoices.test.ts esce 0, e la fattura di prova si apre in un lettore PDF con il totale giusto: `grep -c '*_totale_*' out.txt` stampa 1";

async function createCard(request: APIRequestContext, text: string, bar?: string): Promise<string> {
  const res = await request.post(`/api/boards/${projectId}/tasks`, {
    data: { text, description: "Dalla pagina delle fatture si scarica un PDF con intestazione e totale.", ...(bar ? { bar } : {}) },
  });
  expect(res.ok()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  tasks.push(id);
  return id;
}

async function barOnServer(request: APIRequestContext, id: string): Promise<string | undefined> {
  const res = await request.get(`/api/boards/${projectId}/tasks/${id}`);
  return ((await res.json()) as { task: { bar?: string } }).task.bar;
}

async function openDetails(page: Page, id: string) {
  await page.goto(`/task/${id}`);
  const drawer = page.getByTestId("task-detail-drawer");
  await drawer.getByTestId("task-details-toggle").click();
  const section = drawer.getByTestId("task-bar");
  await section.scrollIntoViewIfNeeded();
  return section;
}

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  topicId = (await createTopic(request, "Fatture", { projectPath })).id;
});
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });
test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, projectId, id);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(projectRoot);
});

test("a card with a bar shows it whole, as plain text, after the description", async ({ page, request }, testInfo) => {
  const id = await createCard(request, "Esportare le fatture in PDF", BAR);
  let section = await openDetails(page, id);
  let body = section.getByTestId("task-bar-body");
  // Plain text: the stars and underscores of a command are not Markdown.
  await expect(body).toHaveText(BAR);
  await expect(section.getByTestId("task-bar-missing")).toHaveCount(0);

  const brief = page.getByTestId("task-brief-scroll");
  const order = await brief.evaluate((el) =>
    [...el.querySelectorAll("[data-testid='task-section-desc'], [data-testid='task-bar'], [data-testid='task-section-subtasks']")].map((n) => n.getAttribute("data-testid")),
  );
  expect(order.indexOf("task-bar")).toBe(order.indexOf("task-section-desc") + 1);

  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    // A phone and a desktop are two layouts: the drawer is opened on each one.
    section = await openDetails(page, id);
    body = section.getByTestId("task-bar-body");
    await expect(body).toHaveText(BAR);
    // The text wraps: nothing in the section is wider than the section.
    expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth), `overflow at ${width}`).toBeLessThanOrEqual(0);
    await testInfo.attach(`bar-${width}`, { body: await page.screenshot({ path: testInfo.outputPath(`bar-${width}.png`) }), contentType: "image/png" });
  }

  // Collapsed is not empty: one line of it stays, and the choice is remembered.
  await page.setViewportSize({ width: 1440, height: 900 });
  section = await openDetails(page, id);
  body = section.getByTestId("task-bar-body");
  await section.getByTestId("task-section-bar").click();
  await expect(body).toHaveCount(0);
  await expect(section.getByText(BAR)).toBeVisible();
  const again = await openDetails(page, id);
  await expect(again.getByTestId("task-section-bar")).toHaveAttribute("data-open", "0");
  await again.getByTestId("task-section-bar").click();
  await expect(again.getByTestId("task-bar-body")).toHaveText(BAR);
});

test("a card without a bar says so, and a person writes it, corrects it and clears it", async ({ page, request }, testInfo) => {
  const id = await createCard(request, "Mandare il promemoria della riunione");
  let section = await openDetails(page, id);
  const missing = section.getByTestId("task-bar-missing");
  await expect(missing).toHaveText(/barra eseguibile \(manca\)|acceptance bar \(missing\)/);
  await testInfo.attach("bar-missing", { body: await page.screenshot({ path: testInfo.outputPath("bar-missing.png") }), contentType: "image/png" });

  // Esc leaves the card as it was, and open: it belongs to the field.
  await missing.click();
  await section.getByRole("textbox").pressSequentially("da buttare");
  await section.getByRole("textbox").press("Escape");
  await expect(section.getByTestId("task-bar-missing")).toBeVisible();
  await expect(page.getByTestId("task-detail-drawer")).toBeVisible();
  expect(await barOnServer(request, id)).toBeUndefined();

  // Written, and read again after opening the card from scratch.
  await section.getByTestId("task-bar-missing").click();
  await section.getByRole("textbox").pressSequentially("Il promemoria arriva 10 minuti prima", { delay: 25 });
  await section.getByRole("textbox").blur();
  await expect(section.getByTestId("task-bar-body")).toHaveText("Il promemoria arriva 10 minuti prima");
  await expect.poll(() => barOnServer(request, id)).toBe("Il promemoria arriva 10 minuti prima");
  section = await openDetails(page, id);
  await expect(section.getByTestId("task-bar-body")).toHaveText("Il promemoria arriva 10 minuti prima");

  // Corrected.
  await section.getByTestId("task-bar-body").click();
  await section.getByRole("textbox").press("End");
  await section.getByRole("textbox").pressSequentially(", a tutti", { delay: 25 });
  await section.getByRole("textbox").blur();
  await expect.poll(() => barOnServer(request, id)).toBe("Il promemoria arriva 10 minuti prima, a tutti");
  await expect(section.getByTestId("task-bar-body")).toHaveText("Il promemoria arriva 10 minuti prima, a tutti");
  await testInfo.attach("bar-written", { body: await page.screenshot({ path: testInfo.outputPath("bar-written.png") }), contentType: "image/png" });

  // Cleared: back to saying it is missing.
  await section.getByTestId("task-bar-body").click();
  await section.getByRole("textbox").fill("");
  await section.getByRole("textbox").blur();
  await expect(section.getByTestId("task-bar-missing")).toBeVisible();
  await expect.poll(() => barOnServer(request, id)).toBeUndefined();
});

test("a field opened and left alone does not undo the bar an agent writes meanwhile", async ({ page, request }) => {
  const id = await createCard(request, "Riordinare i contratti per scadenza");
  const section = await openDetails(page, id);
  await section.getByTestId("task-bar-missing").click();
  await expect(section.getByRole("textbox")).toBeFocused();

  // The drawer has the new card in hand before the person leaves the field.
  const refreshed = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname.endsWith(`/tasks/${id}`));
  const bar = "I contratti sono in ordine di scadenza";
  expect((await request.patch(`/api/boards/${projectId}/tasks/${id}`, { data: { bar } })).ok()).toBe(true);
  await (await refreshed).finished();

  await section.getByRole("textbox").blur();
  await expect(section.getByTestId("task-bar-body")).toHaveText(bar);
  expect(await barOnServer(request, id)).toBe(bar);
});
