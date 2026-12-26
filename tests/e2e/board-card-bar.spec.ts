/**
 * board-card-bar.spec.ts: how one sees that a card is done (its acceptance bar)
 * is read and written in the drawer, first of its details, and read again next to
 * the buttons that decide on a delivery.
 *
 * It records video because writing is a behaviour: the field is empty, the
 * person types, the card is opened again and the text is there.
 *
 * @covers KANBAN-135
 */
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { testServerEnv } from "./helpers/test-server";
import { projectIdForPath } from "../../shared/board";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on"), viewport: { width: 1440, height: 900 } });

// Unique in the parent folder: the board shows the last one, and a demo must
// read like a real board.
const projectRoot = canonicalTmpDir("e2e-card-bar");
const projectPath = `${projectRoot}/Amministrazione`;
const projectId = projectIdForPath(projectPath);
const preview = `${testServerEnv().TOPICS_HOME}/media/e2e-card-bar-invoice.svg`;
const tasks: string[] = [];
let topicId: string | null = null;

const BAR = "bun test invoices.test.ts esce 0, e la fattura di prova si apre in un lettore PDF con il totale giusto: `grep -c '*_totale_*' out.txt` stampa 1";
// As long as a real card's: the details open in a low scroller, and what stands
// after a text like this one is below the fold.
const LONG_DESCRIPTION = [
  "Dalla pagina delle fatture si scarica un PDF con l'intestazione dello studio, i dati del cliente, le righe, l'imponibile e il totale.",
  "Oggi chi prepara le fatture copia i valori in un foglio a parte e lo stampa: il totale si ricalcola a mano e due volte, a ottobre, quello stampato non era quello registrato.",
  "Il PDF nasce dagli stessi dati della pagina, quindi i numeri non si riscrivono. Le righe lunghe vanno a capo, una fattura con molte righe continua su una seconda pagina con l'intestazione ripetuta.",
  "Il nome del file è il numero della fattura e il nome del cliente. Le fatture già inviate si scaricano uguali a come sono state inviate, anche se i dati del cliente sono cambiati dopo.",
  "Restano fuori l'invio per posta e la firma digitale, che hanno una card loro.",
].join("\n\n");

async function createCard(request: APIRequestContext, text: string, more: { bar?: string; description?: string } = {}): Promise<string> {
  const res = await request.post(`/api/boards/${projectId}/tasks`, {
    data: { text, description: "Dalla pagina delle fatture si scarica un PDF con intestazione e totale.", source: "riunione del lunedì", ...more },
  });
  expect(res.ok()).toBe(true);
  const { id } = (await res.json()) as { id: string };
  tasks.push(id);
  return id;
}

async function patch(request: APIRequestContext, id: string, data: Record<string, unknown>) {
  expect((await request.patch(`/api/boards/${projectId}/tasks/${id}`, { data })).ok()).toBe(true);
}

async function onServer(request: APIRequestContext, id: string): Promise<{ bar?: string; description?: string }> {
  const res = await request.get(`/api/boards/${projectId}/tasks/${id}`);
  return ((await res.json()) as { task: { bar?: string; description?: string } }).task;
}
const barOnServer = async (request: APIRequestContext, id: string) => (await onServer(request, id)).bar;

async function openDetails(page: Page, id: string) {
  await page.goto(`/task/${id}`);
  const drawer = page.getByTestId("task-detail-drawer");
  await drawer.getByTestId("task-details-toggle").click();
  await expect(drawer.getByTestId("task-brief-scroll")).toBeVisible();
  return drawer.getByTestId("task-bar");
}

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(`${testServerEnv().TOPICS_HOME}/media`, { recursive: true });
  writeFileSync(preview, '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="220" font-family="sans-serif"><rect width="480" height="220" fill="#ffffff"/><text x="28" y="48" font-size="22" fill="#1f2937">Fattura 2026/118</text><text x="28" y="82" font-size="14" fill="#6b7280">Consulenza, novembre</text><text x="380" y="82" font-size="14" fill="#6b7280">1.200,00</text><rect x="28" y="150" width="424" height="1" fill="#d1d5db"/><text x="28" y="184" font-size="18" fill="#1f2937">Totale</text><text x="368" y="184" font-size="18" fill="#1f2937">1.464,00</text></svg>');
  topicId = (await createTopic(request, "Fatture", { projectPath })).id;
});
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });
test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, projectId, id);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(projectRoot);
  unlinkSync(preview);
});

test("a card with a bar shows it whole, as plain text, without scrolling past the description", async ({ page, request }, testInfo) => {
  const id = await createCard(request, "Esportare le fatture in PDF", { bar: BAR, description: LONG_DESCRIPTION });
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    // A phone and a desktop are two layouts: the drawer is opened on each one.
    const section = await openDetails(page, id);
    const body = section.getByTestId("task-bar-body");
    // Plain text: the stars and underscores of a command are not Markdown.
    await expect(body).toHaveText(BAR);
    await expect(body, `the whole bar is on screen at ${width}`).toBeInViewport({ ratio: 1 });
    // Nothing drawn above it: on a card at work, what the session costs takes the whole fold.
    await expect.poll(() => page.getByTestId("task-brief-scroll").evaluate((el) =>
      ([...el.children].find((child) => child.getBoundingClientRect().height > 0) as HTMLElement | undefined)?.dataset.testid)).toBe("task-bar");
    // The text wraps: nothing in the section is wider than the section.
    expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth), `overflow at ${width}`).toBeLessThanOrEqual(0);
    await testInfo.attach(`bar-${width}`, { body: await page.screenshot({ path: testInfo.outputPath(`bar-${width}.png`) }), contentType: "image/png" });
  }
});

test("a delivery is decided with the bar next to the buttons, nothing opened", async ({ page, request }, testInfo) => {
  const id = await createCard(request, "Esportare le fatture in PDF", { bar: BAR, description: LONG_DESCRIPTION });
  await patch(request, id, { status: "in_progress" });
  const drawer = page.getByTestId("task-detail-drawer");
  // At work there is nothing to decide, and the head stays as it was.
  await page.goto(`/task/${id}`);
  await expect(drawer.getByTestId("task-head-strip")).toBeVisible();
  await expect(drawer.getByTestId("task-head-bar")).toHaveCount(0);

  await patch(request, id, { status: "review", previewImage: preview });
  expect((await request.post(`/api/test/tasks/${id}/delivery`, {
    data: { branch: "task/fatture-pdf", commit: "delivered-commit", filesChanged: 4, insertions: 180, deletions: 12 },
  })).ok()).toBe(true);
  for (const width of [375, 768, 1440, 3440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/task/${id}`);
    await expect(drawer.getByTestId("task-approve")).toBeInViewport();
    await expect(drawer.getByTestId("task-brief-scroll")).toHaveCount(0);
    const bar = drawer.getByTestId("task-head-bar");
    await expect(bar).toContainText(BAR);
    await expect(bar).toBeInViewport({ ratio: 1 });
    expect(await bar.evaluate((el) => el.scrollHeight - el.clientHeight), `its end is not cut at ${width}`).toBeLessThanOrEqual(0);
    expect(await drawer.evaluate((el) => el.scrollWidth - el.clientWidth), `overflow at ${width}`).toBeLessThanOrEqual(1);
    await testInfo.attach(`review-${width}`, { body: await page.screenshot({ path: testInfo.outputPath(`review-${width}.png`) }), contentType: "image/png" });
  }
});

test("a card still open offers the line, and a person writes it, corrects it and clears it", async ({ page, request }, testInfo) => {
  const id = await createCard(request, "Mandare il promemoria della riunione");
  let section = await openDetails(page, id);
  const missing = section.getByTestId("task-bar-missing");
  await expect(missing).toHaveText(/\+ (finita quando|done when)/);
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

  // Cleared: back to the offer.
  await section.getByTestId("task-bar-body").click();
  await section.getByRole("textbox").fill("");
  await section.getByRole("textbox").blur();
  await expect(section.getByTestId("task-bar-missing")).toBeVisible();
  await expect.poll(() => barOnServer(request, id)).toBeUndefined();
});

test("a closed card without a bar is not asked for one", async ({ page, request }) => {
  const id = await createCard(request, "Archiviare i contratti del 2025");
  await patch(request, id, { status: "done" });
  await openDetails(page, id);
  const drawer = page.getByTestId("task-detail-drawer");
  await expect(drawer.getByTestId("task-section-desc")).toBeVisible();
  await expect(drawer.getByTestId("task-bar")).toHaveCount(0);
});

for (const field of ["bar", "description"] as const) {
  test(`the ${field} field: Esc is its own, and left alone it does not undo what an agent writes meanwhile`, async ({ page, request }) => {
    const id = await createCard(request, "Riordinare i contratti per scadenza", { bar: "Sono in ordine" });
    // Nobody saves in this test: the text on screen says it too late, a save is already gone by then.
    const saves: string[] = [];
    page.on("request", (r) => { if (r.method() === "PATCH" && r.url().endsWith(`/tasks/${id}`)) saves.push(r.postData() ?? ""); });
    const section = await openDetails(page, id);
    const brief = page.getByTestId("task-brief-scroll");
    const body = { bar: brief.getByTestId("task-bar-body"), description: brief.getByTestId("task-desc-body") };
    const other = field === "bar" ? "description" : "bar";

    // Esc gives up the edit and leaves the card open.
    await body[field].click();
    await brief.getByRole("textbox").pressSequentially("da buttare");
    await brief.getByRole("textbox").press("Escape");
    await expect(body[field]).not.toContainText("da buttare");
    await expect(page.getByTestId("task-detail-drawer")).toBeVisible();
    await expect(section).toBeVisible();

    // The field is open and untouched while an agent writes both: the other one
    // is on screen with the new text, so the drawer has the new card in hand.
    await body[field].click();
    await expect(brief.getByRole("textbox")).toBeFocused();
    const written = { bar: "I contratti sono in ordine di scadenza", description: "Dal più vicino al più lontano, i rinnovi taciti in fondo." };
    await patch(request, id, written);
    await expect(body[other]).toHaveText(written[other]);

    await brief.getByRole("textbox").blur();
    await expect(body[field]).toHaveText(written[field]);
    expect(await onServer(request, id)).toMatchObject(written);
    expect(saves).toEqual([]);
  });
}
