/**
 * The task drawer is a desk with the chat in plain view: a card in review and
 * a card at work, from a phone to an ultrawide screen. The conversation is
 * visible with no scrolling, the decision buttons answer, and the old
 * messages are one scroll away. The photos taken here sit next to the study
 * boards in the delivery.
 * @covers KANBAN-05
 */
import { test, expect, type APIRequestContext } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTopic, deleteTask, resetPaneStore } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { projectIdForPath } from '../../shared/board';

hermetic(test);

const projectPath = canonicalTmpDir('e2e-desk-visible-chat');
const projectId = projectIdForPath(projectPath);
const tasks: string[] = [];
const topics: string[] = [];
const BAR = 'The chart names its source and `bun test chart-source.test.ts` exits 0.';

async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(path, { data });
  expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
  return response.json();
}

async function seed(request: APIRequestContext, text: string, status: 'review' | 'in_progress') {
  const topic = await createTopic(request, text, { projectPath });
  topics.push(topic.id);
  const task = await post(request, `/api/boards/${projectId}/tasks`, { text, description: 'Explain which source supplies the chart.', bar: BAR });
  tasks.push(task.id);
  expect((await request.patch(`/api/boards/${projectId}/tasks/${task.id}`, { data: { status } })).ok()).toBe(true);
  await post(request, `/api/test/tasks/${task.id}/bind-topic`, { topicId: topic.id });
  const { message } = await post(request, `/api/test/topics/${topic.id}/session-row`, { role: 'assistant', content: 'Checked the source registry.' });
  for (let i = 1; i <= 30; i++) {
    await post(request, `/api/boards/${projectId}/tasks/${task.id}/comments`, { content: `Note ${i}: a line long enough to fill the thread.`, quiet: true });
  }
  await post(request, `/api/test/tasks/${task.id}/anchored-comment`, { content: 'The source is identified and the chart reads it.', author: 'agent', messageId: message.id });
  if (status === 'review') {
    await post(request, `/api/test/tasks/${task.id}/delivery`, { branch: 'task/desk', commit: 'desk-commit', filesChanged: 3, insertions: 12, deletions: 2 });
  }
  return task.id as string;
}

test.beforeAll(() => { mkdirSync(projectPath, { recursive: true }); });
test.beforeEach(async ({ request }) => { await resetPaneStore(request, []); });
test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, projectId, id);
  for (const id of topics) await deleteTopic(request, id);
  removeTmpDir(projectPath);
});

for (const width of [375, 1440]) {
  for (const status of ['review', 'in_progress'] as const) {
    test(`${status} at ${width}px: chat in view, decisions answer, old messages reachable`, async ({ page, request }, testInfo) => {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      const taskId = await seed(request, `Desk ${status} ${width}`, status);
      await page.goto(`/task/${taskId}`);
      const drawer = page.getByTestId('task-detail-drawer');
      const scroller = drawer.getByTestId('task-session-column').getByTestId('task-conversation-scroll');
      await expect(scroller).toBeVisible({ timeout: 20_000 });

      // The chat is in the first screen: no page scroll, the composer is on screen.
      await expect(scroller).toBeInViewport();
      await expect(drawer.getByTestId('task-composer')).toBeInViewport();
      const box = await scroller.boundingBox();
      expect(box!.height, 'the thread has room to read').toBeGreaterThan(120);

      // Old messages: the first note is reached by scrolling the thread to the top.
      await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
      await expect(scroller.getByText('Note 1:', { exact: false }).first()).toBeVisible();

      const name = `desk-${status}-${width}`;
      await testInfo.attach(name, { body: await page.screenshot({ path: testInfo.outputPath(`${name}.png`) }), contentType: 'image/png' });

      if (status === 'review') {
        const band = drawer.getByTestId('task-head-delivery');
        for (const id of ['task-approve', 'task-send-back', 'task-land']) await expect(band.getByTestId(id)).toBeInViewport();
        await band.getByTestId('task-approve').click();
        await expect.poll(async () => {
          const list = await (await request.get(`/api/boards/${projectId}/tasks`)).json();
          const found = (Array.isArray(list) ? list : list.tasks ?? []).find((t: { id: string }) => t.id === taskId);
          return found?.status;
        }, 'approving answers: the card leaves review').not.toBe('review');
      }
    });
  }
}

for (const width of [768, 3440]) {
  test(`the desk keeps the chat in view at ${width}px`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const taskId = await seed(request, `Desk wide ${width}`, 'review');
    await page.goto(`/task/${taskId}`);
    const drawer = page.getByTestId('task-detail-drawer');
    await expect(drawer.getByTestId('task-conversation-scroll')).toBeInViewport({ timeout: 20_000 });
    await expect(drawer.getByTestId('task-head-delivery').getByTestId('task-land')).toBeInViewport();
    const name = `desk-review-${width}`;
    await testInfo.attach(name, { body: await page.screenshot({ path: testInfo.outputPath(`${name}.png`) }), contentType: 'image/png' });
  });
}
