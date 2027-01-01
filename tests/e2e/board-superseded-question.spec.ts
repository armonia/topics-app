/**
 * A drawer still showing a question a newer one replaced: pressing a board label
 * there runs nothing, says why and shows the newer question, whose button works.
 * The label is «La prendo in mano io»: its order is visible on the card (it goes
 * to work), so the orders that left are counted there.
 *
 * @covers OUTBOUND-03
 */
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { openAddMenuItem } from './helpers/add-menu';
import { projectRow } from './helpers/project-row';
import { boardIdFor, ensureBoardProject } from './helpers/board-project';

hermetic(test);

const LABEL = 'La prendo in mano io';
const root = canonicalTmpDir('e2e-superseded-question');
const projectPath = `${root}/Superseded`;
const board = boardIdFor(projectPath);
let topicId = '';
let taskId = '';

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  topicId = (await createTopic(request, 'Superseded', { projectPath })).id;
  await ensureBoardProject(request, board);
});

test.afterAll(async ({ request }) => {
  if (taskId) await deleteTask(request, board, taskId);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(root);
});

for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`at ${size.width}: a press on a replaced question runs nothing and says so`, async ({ page, request }, testInfo) => {
    test.info().annotations.push({ type: 'spec', description: 'OUTBOUND-03' });
    await resetPaneStore(request, []);
    await resetProjectPanes(request, projectPath);
    await seedProjectPane(request, projectPath);
    const title = `Chi lo fa ${size.width}-${testInfo.retry}`;
    const born = await request.post(`/api/boards/${board}/tasks`, { data: { text: title } });
    expect(born.ok(), await born.text()).toBe(true);
    taskId = ((await born.json()) as { id: string }).id;
    const detail = `/api/boards/${board}/tasks/${taskId}`;
    expect((await request.patch(detail, { data: { status: 'in_progress' } })).ok()).toBe(true);
    expect((await request.post(`/api/test/tasks/${taskId}/bind-topic`, { data: { topicId } })).ok()).toBe(true);
    const agent = `/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/tasks/${taskId}`;
    const ask = async (content: string) => {
      const res = await request.post(`${agent}/comments`, { data: { content, options: [LABEL, 'Non adesso'] } });
      expect(res.status(), await res.text()).toBe(201);
    };
    await ask('La prendi tu?');
    expect((await request.patch(agent, { data: { status: 'review', summary: '**Cosa e perché**: a question.' } })).status()).toBe(200);
    const status = async () => ((await (await request.get(detail)).json()) as { task: { status: string } }).task.status;

    // The wide window opens the board, where the card is clicked; the narrow width is set on the open drawer.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    const projects = page.getByRole('button', { name: /sezione Progetti/ });
    if ((await projects.count()) > 0 && (await projects.getAttribute('aria-expanded')) === 'false') await projects.click();
    await projectRow(page, /Superseded/).click();
    await expect(page.getByTestId('project-window')).toBeVisible({ timeout: 15_000 });
    await (await openAddMenuItem(page, 'new-tab-create-kanban')).click();

    // The panel keeps showing the first question: its reads answer what they answered then, until it writes.
    const snapshot = await (await request.get(detail)).text();
    let frozen = true;
    await page.route((url) => url.pathname === detail, (route) =>
      frozen && route.request().method() === 'GET' ? route.fulfill({ contentType: 'application/json', body: snapshot }) : route.continue());
    await page.route((url) => url.pathname === `${detail}/comments`, (route) => {
      if (route.request().method() === 'POST') frozen = false;
      return route.continue();
    });
    await page.getByTestId('kanban-board').locator(`[data-task-card="${taskId}"]`).getByText(title).click();
    const drawer = page.getByTestId('task-detail-drawer');
    await page.setViewportSize(size);
    const box = drawer.getByTestId('task-ask-box');
    await expect(box).toContainText('La prendi tu?', { timeout: 15_000 });
    await ask('La prendi tu, con la versione nuova?');
    const before = await page.screenshot({ path: testInfo.outputPath(`before-${size.width}.png`) });
    await testInfo.attach(`before-${size.width}`, { body: before, contentType: 'image/png' });

    await box.getByTestId('open-question-option').filter({ hasText: LABEL }).click();
    await expect(drawer.getByTestId('task-answer-stale')).toHaveText('Questa domanda è stata superata da una più nuova');
    await expect(box).toContainText('con la versione nuova', { timeout: 15_000 });
    expect(await status(), 'no order left').toBe('review');
    const after = await page.screenshot({ path: testInfo.outputPath(`after-${size.width}.png`) });
    await testInfo.attach(`after-${size.width}`, { body: after, contentType: 'image/png' });

    await box.getByTestId('open-question-option').filter({ hasText: LABEL }).click();
    await expect.poll(status, { message: 'the pending question takes its press, once' }).toBe('in_progress');
  });
}
