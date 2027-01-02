/**
 * The answer being written to a card stays with that card. Two cards in review
 * ask something: what is typed in the free answer of the first is not in the second,
 * and is still in the first when the person goes back to it.
 *
 * The cards are opened from the board, without a reload: the draft key that all
 * cards shared was read by the drawer switching from one to the other.
 *
 * @covers TDRAFT-01
 */
import { test, expect, type APIRequestContext } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { openAddMenuItem } from './helpers/add-menu';
import { projectRow } from './helpers/project-row';
import { projectIdForPath } from '../../shared/board';

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 } });

const projectRoot = canonicalTmpDir('e2e-answer-draft');
const projectPath = `${projectRoot}/Answers`;
const projectId = projectIdForPath(projectPath);
const tasks: string[] = [];
let topicId = '';

/** A card in review with a question, delivered through the agent's own door. */
async function asking(request: APIRequestContext, title: string, question: string): Promise<string> {
  const born = await request.post(`/api/boards/${projectId}/tasks`, { data: { text: title } });
  expect(born.ok(), await born.text()).toBe(true);
  const { id } = (await born.json()) as { id: string };
  tasks.push(id);
  expect((await request.patch(`/api/boards/${projectId}/tasks/${id}`, { data: { status: 'in_progress' } })).ok()).toBe(true);
  expect((await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId } })).ok()).toBe(true);
  const agent = `/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/tasks/${id}`;
  const delivered = await request.patch(agent, { data: { status: 'review', summary: '**Cosa e perché**: a change.', humanAsk: question } });
  expect(delivered.status(), await delivered.text()).toBe(200);
  return id;
}

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  topicId = (await createTopic(request, 'Answers', { projectPath })).id;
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
});

test('TDRAFT-01: what is typed under «Altro» stays with its card', async ({ page, request }, testInfo) => {
  test.info().annotations.push({ type: 'spec', description: 'TDRAFT-01' });
  const first = await asking(request, 'Sfondo della home', 'Quale sfondo uso per la home?');
  const second = await asking(request, 'Titolo della home', 'Quale titolo uso per la home?');

  await page.goto('/');
  const projects = page.getByRole('button', { name: /sezione Progetti/ });
  if ((await projects.count()) > 0 && (await projects.getAttribute('aria-expanded')) === 'false') await projects.click();
  await projectRow(page, /Answers/).click();
  await expect(page.getByTestId('project-window')).toBeVisible({ timeout: 15_000 });
  await (await openAddMenuItem(page, 'new-tab-create-kanban')).click();
  await expect(page.getByTestId('kanban-board')).toBeVisible({ timeout: 15_000 });

  const drawer = page.getByTestId('task-detail-drawer');
  const ask = drawer.getByTestId('task-ask-box');
  const other = ask.getByTestId('open-question-other');
  const open = async (id: string, question: string) => {
    await page.locator(`[data-task-card="${id}"]`).click();
    await expect(ask).toContainText(question, { timeout: 15_000 });
  };

  await open(first, 'Quale sfondo uso per la home?');
  await other.fill('il grigio caldo');
  await open(second, 'Quale titolo uso per la home?');
  await expect(other).toHaveValue('');
  await testInfo.attach('second-card', { body: await page.screenshot({ path: testInfo.outputPath('second-card.png') }), contentType: 'image/png' });
  await open(first, 'Quale sfondo uso per la home?');
  await expect(other).toHaveValue('il grigio caldo');
  await testInfo.attach('first-card', { body: await page.screenshot({ path: testInfo.outputPath('first-card.png') }), contentType: 'image/png' });
});
