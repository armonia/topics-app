/**
 * A delivery with its five fields and an open question leaves in view what
 * changes, the risk, the decision, the preview and the question. The full delivery
 * and the notes between agents sit under a closed «Details», with no text cut.
 * The board card shows the change line only.
 *
 * The thread is written through the agent's own door (the session routes), so
 * the `delivery` kind and the note mark are the server's, not faked here.
 *
 * @covers KANBAN-161
 */
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { openAddMenuItem } from './helpers/add-menu';
import { projectRow } from './helpers/project-row';
import { drawWholeReviewCards } from './helpers/whole-review-card';
import { testServerEnv } from './helpers/test-server';
import { projectIdForPath } from '../../shared/board';
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on"), viewport: { width: 1440, height: 900 } });

// Unique in the parent folder: the board shows the last one.
const projectRoot = canonicalTmpDir('e2e-delivery-details');
const projectPath = `${projectRoot}/Interfaccia`;
const projectId = projectIdForPath(projectPath);
const preview = `${testServerEnv().TOPICS_HOME}/media/e2e-delivery-details-sidebar.svg`;
const tasks: string[] = [];
let topicId: string | null = null;

const TITLE = 'Allineare la sidebar: una distanza sola fra tessere, progetti e righe';
const CHANGE = "nella sidebar il progetto aperto è a filo della card, le chat stanno rientrate al suo interno e le tre tessere hanno la stessa forma, con numeri e cerchio accanto all'icona, anche sul telefono.";
const SUMMARY = [
  `**Cosa e perché**: ${CHANGE}`,
  '**Prova**: `bun run gates:deliver` exit 0; riferimenti `screens` rigenerati dalla CI (6 schermate, cambia solo la sidebar); affiancate a 1440, 768 e 375 allegate.',
  '**Come verificarlo tu**: guarda le affiancate desktop e telefono.',
  "**Rischio e come si annulla**: cambia solo l'aspetto della sidebar; si annulla con il revert della PR.",
  '**Decisione**: unire, se le tre impaginazioni ti vanno.',
].join('\n');
const PROGRESS = "⏳ Ramo ribasato su main, gates:deliver exit 0. La CI ora rigenera le immagini di riferimento; poi controllo i diff, rifaccio l'affiancata del telefono e consegno (circa 40 min).";
const VERDICT = "Verdetto: unire. Guardati Mac e telefono: titoli allineati agli orari, righe alla stessa distanza, numeri e cerchio accanto all'icona, niente tagli. CI verde, si unisce pulita.";
const QUESTION = 'Unisco la sidebar allineata su main?';

/** One fragment of each text that must wait under «Details». None of them is part of the change line. */
const FOLDED = [
  'bun run gates:deliver',
  'affiancate a 1440, 768 e 375 allegate',
  'guarda le affiancate desktop e telefono',
  "rifaccio l'affiancata del telefono",
  'titoli allineati agli orari',
];
/** Read before answering: outside «Details», next to the change, and once more inside the full delivery. */
const IN_VIEW = [
  ['task-delivery-risk', 'si annulla con il revert della PR'],
  ['task-delivery-decision', 'unire, se le tre impaginazioni ti vanno'],
] as const;

async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(path, { data });
  expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
  return response.json();
}

/**
 * A card in review as an agent leaves it: a progress note, the delivery declared
 * with `summary` and the question in `humanAsk`, then the reviewer's verdict.
 */
async function seed(request: APIRequestContext): Promise<string> {
  const id = (await post(request, `/api/boards/${projectId}/tasks`, { text: TITLE })).id as string;
  tasks.push(id);
  const atWork = await request.patch(`/api/boards/${projectId}/tasks/${id}`, { data: { status: 'in_progress', previewImage: preview } });
  expect(atWork.ok()).toBe(true);
  await post(request, `/api/test/tasks/${id}/bind-topic`, { topicId });
  const agent = `/api/sessions/${encodeURIComponent(`topic:${topicId!.slice(0, 8)}`)}/tasks/${id}`;
  await post(request, `${agent}/comments`, { content: PROGRESS });
  const delivered = await request.patch(agent, { data: { status: 'review', summary: SUMMARY, humanAsk: QUESTION } });
  expect(delivered.status(), await delivered.text()).toBe(200);
  await post(request, `${agent}/comments`, { content: VERDICT });

  const stored = await (await request.get(`/api/boards/${projectId}/tasks/${id}`)).json() as {
    task: { status: string; previewImage?: string; humanAsk?: string };
    comments: { kind: string; content: string; agentNote?: boolean | null }[];
  };
  expect(stored.task).toMatchObject({ status: 'review', previewImage: preview, humanAsk: QUESTION });
  const row = (content: string) => stored.comments.find((c) => c.content === content);
  expect(row(SUMMARY)?.kind).toBe('delivery');
  expect(row(PROGRESS)?.agentNote).toBe(true);
  expect(row(VERDICT)?.agentNote).toBe(true);
  return id;
}

async function openBoard(page: Page) {
  await page.goto('/');
  const projects = page.getByRole('button', { name: /sezione Progetti/ });
  if ((await projects.count()) > 0 && (await projects.getAttribute('aria-expanded')) === 'false') await projects.click();
  const row = projectRow(page, /Interfaccia/);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  await expect(page.getByTestId('project-window')).toBeVisible({ timeout: 15_000 });
  const item = await openAddMenuItem(page, 'new-tab-create-kanban');
  await item.click();
  await expect(page.getByTestId('kanban-board')).toBeVisible({ timeout: 15_000 });
}

/** Folded means in the page and not on screen; each fragment has one home, «Details». */
async function expectFolded(drawer: Locator) {
  const details = drawer.getByTestId('task-delivery-details');
  await expect(details).toHaveCount(1);
  await expect(details).not.toHaveAttribute('open', '');
  for (const text of FOLDED) {
    await expect(details.getByText(text), text).toHaveCount(1);
    await expect(details.getByText(text), text).toBeHidden();
    await expect(drawer.getByText(text), `${text} has no second copy outside Details`).toHaveCount(1);
  }
}

/** With the question open, risk and decision are drawn outside the closed «Details». */
async function expectRiskAndDecisionOutsideDetails(drawer: Locator) {
  const details = drawer.getByTestId('task-delivery-details');
  await expect(details).toHaveCount(1);
  await expect(details).not.toHaveAttribute('open', '');
  for (const [testId, text] of IN_VIEW) {
    await expect(drawer.getByTestId(testId), testId).toContainText(text);
    await expect(drawer.getByTestId(testId), testId).toBeVisible();
    await expect(details.getByTestId(testId), `${testId} is outside Details`).toHaveCount(0);
    await expect(details.getByText(text), text).toHaveCount(1);
    await expect(details.getByText(text), text).toBeHidden();
  }
}

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(`${testServerEnv().TOPICS_HOME}/media`, { recursive: true });
  writeFileSync(preview, '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="240" font-family="sans-serif"><rect width="480" height="240" fill="#ffffff"/><rect x="24" y="24" width="136" height="56" rx="8" fill="#e5e7eb"/><rect x="172" y="24" width="136" height="56" rx="8" fill="#e5e7eb"/><rect x="320" y="24" width="136" height="56" rx="8" fill="#e5e7eb"/><text x="24" y="120" font-size="16" fill="#111827">Progetto aperto</text><text x="44" y="156" font-size="14" fill="#374151">Chat sulla sidebar</text><text x="44" y="188" font-size="14" fill="#374151">Chat sul telefono</text></svg>');
  topicId = (await createTopic(request, 'Sidebar', { projectPath })).id;
});
test.beforeEach(async ({ request }) => {
  await resetPaneStore(request, []);
  await resetProjectPanes(request, projectPath);
  await seedProjectPane(request, projectPath);
});
test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, projectId, id);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(projectRoot);
  unlinkSync(preview);
});

test('a review drawer shows the change, the risk, the decision, the preview and the question; the rest waits under Details', async ({ page, request }, testInfo) => {
  test.info().annotations.push({ type: 'spec', description: 'KANBAN-161' });
  const id = await seed(request);
  const drawer = page.getByTestId('task-detail-drawer');
  for (const width of [1440, 390]) {
    // A phone and a desktop are two layouts: the drawer is opened on each one.
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/task/${id}`);
    const change = drawer.getByTestId('task-delivery-change');
    // The block also carries the risk and the decision: the change is its first line.
    await expect(change.locator('> p').first()).toHaveText(CHANGE);
    await expect(change).toBeInViewport();
    await expect(drawer.getByTestId('delivery-evidence').locator('img')).toBeVisible();
    await expect(drawer.getByTestId('task-ask-box')).toContainText(QUESTION);
    await expectRiskAndDecisionOutsideDetails(drawer);
    for (const [testId] of IN_VIEW) await expect(drawer.getByTestId(testId), testId).toBeInViewport({ ratio: 1 });
    await expect(drawer.getByTestId('task-head-outcome')).toHaveCount(0);
    await expect(drawer.getByTestId('task-thread-empty')).toHaveCount(0);
    await expectFolded(drawer);
    await testInfo.attach(`drawer-closed-${width}`, { body: await page.screenshot({ path: testInfo.outputPath(`drawer-closed-${width}.png`) }), contentType: 'image/png' });

    const details = drawer.getByTestId('task-delivery-details');
    await details.locator('> summary').click();
    await expect(details).toHaveAttribute('open', '');
    for (const text of [...FOLDED, ...IN_VIEW.map(([, text]) => text)]) await expect(details.getByText(text), text).toBeVisible();
    // The delivery is whole in there, its first section and its headings included.
    await expect(details.getByText(CHANGE)).toBeVisible();
    for (const heading of ['Cosa e perché', 'Prova', 'Come verificarlo tu', 'Rischio e come si annulla', 'Decisione']) {
      await expect(details.getByText(heading, { exact: true }), heading).toBeVisible();
    }
    expect(await drawer.evaluate((el) => el.scrollWidth - el.clientWidth), `overflow at ${width}`).toBeLessThanOrEqual(1);
    await testInfo.attach(`drawer-open-${width}`, { body: await page.screenshot({ path: testInfo.outputPath(`drawer-open-${width}.png`) }), contentType: 'image/png' });
  }
});

test('the board card of that delivery shows the change line only', async ({ page, request }, testInfo) => {
  test.info().annotations.push({ type: 'spec', description: 'KANBAN-161' });
  const id = await seed(request);
  // The sidebar path to the board needs a desktop width: open there, then narrow to the phone.
  // In its column a card that asks is its question and its answers: the change line is on the whole card (KANBAN-REVIEW-CARD-01).
  await drawWholeReviewCards(page, projectId);
  await openBoard(page);
  const card = page.getByTestId('kanban-column-merged').locator(`[data-task-card="${id}"]`);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(card.getByText(CHANGE)).toBeVisible({ timeout: 15_000 });
    for (const text of [...FOLDED, ...IN_VIEW.map(([, text]) => text), 'Cosa e perché', 'Come verificarlo tu']) await expect(card, text).not.toContainText(text);
    await testInfo.attach(`card-${width}`, { body: await card.screenshot({ path: testInfo.outputPath(`card-${width}.png`) }), contentType: 'image/png' });
  }
});

test.describe('on a touch phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the question opens whole above the reply field and above Approve, and the risk can be read over it', async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: 'spec', description: 'KANBAN-161' });
    const id = await seed(request);
    await page.goto(`/task/${id}`);
    const drawer = page.getByTestId('task-detail-drawer');
    const ask = drawer.getByTestId('task-ask-box');
    await expect(ask).toContainText(QUESTION);
    await expect(drawer.getByTestId('delivery-evidence').locator('img')).toBeVisible();
    await expectRiskAndDecisionOutsideDetails(drawer);
    // No scroll before the measure: this is what the person sees on opening the card.
    await expect(ask).toBeInViewport({ ratio: 1 });
    const composer = drawer.getByTestId('task-composer');
    const approve = drawer.getByTestId('task-approve');
    await expect(composer).toBeVisible();
    await expect(approve).toBeVisible();
    // The drawer slides in: the boxes are read again until the layout holds.
    await expect(async () => {
      const [askBox, composerBox, approveBox] = await Promise.all([ask.boundingBox(), composer.boundingBox(), approve.boundingBox()]);
      if (!askBox || !composerBox || !approveBox) throw new Error('a box is not on screen');
      const askBottom = askBox.y + askBox.height;
      expect(askBottom, 'question above the reply field').toBeLessThanOrEqual(composerBox.y + 1);
      expect(askBottom, 'question above Approve').toBeLessThanOrEqual(approveBox.y + 1);
    }).toPass({ timeout: 10_000 });
    // The question rides over the thread: the risk must have room above it, at open or after scrolling.
    const risk = drawer.getByTestId('task-delivery-risk');
    await expect(async () => {
      await risk.evaluate((el) => el.scrollIntoView({ block: 'start' }));
      const [riskBox, askBox] = await Promise.all([risk.boundingBox(), ask.boundingBox()]);
      if (!riskBox || !askBox) throw new Error('a box is not on screen');
      expect(riskBox.y + riskBox.height, 'risk above the question').toBeLessThanOrEqual(askBox.y + 1);
      await expect(risk).toBeInViewport({ ratio: 1 });
    }).toPass({ timeout: 10_000 });
    await testInfo.attach('drawer-touch-390', { body: await page.screenshot({ path: testInfo.outputPath('drawer-touch-390.png') }), contentType: 'image/png' });
  });
});
