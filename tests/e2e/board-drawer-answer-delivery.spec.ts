/**
 * An option pressed in the DRAWER of a card in review reaches the card's agent.
 * The CLI is a fake that writes down every message it is handed.
 *
 * @covers OUTBOUND-03
 */
import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic, resetPaneStore, resetProjectPanes, seedProjectPane } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { openAddMenuItem } from './helpers/add-menu';
import { projectRow } from './helpers/project-row';
import { boardIdFor, ensureBoardProject } from './helpers/board-project';
import { installQueueTurnsCli } from './helpers/fake-claude-cli';
import { VIDEO_ON } from './video-evidence';

hermetic(test);
test.use({ viewport: { width: 1440, height: 900 }, video: VIDEO_ON });

const root = canonicalTmpDir('e2e-drawer-answer');
const projectPath = `${root}/Delivery`;
const board = boardIdFor(projectPath);
const log = `${root}/agent.jsonl`;
let topicId = '';
let taskId = '';
let removeCli = () => {};

/** The messages the agent was handed that carry `words`: a card's resume envelope puts them near its head. */
const received = (words: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
  .map((line) => JSON.parse(line) as { event: string; full?: string })
  .filter((e) => e.event === 'received' && e.full?.includes(words));

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  removeCli = installQueueTurnsCli(log);
  topicId = (await createTopic(request, 'Delivery', { projectPath })).id;
  await ensureBoardProject(request, board);
});

test.afterAll(async ({ request }) => {
  removeCli();
  if (taskId) await deleteTask(request, board, taskId);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(root);
});

test('an option pressed in the drawer of a card in review reaches its agent', async ({ page, request }, testInfo) => {
  test.info().annotations.push({ type: 'spec', description: 'OUTBOUND-03' });
  await resetPaneStore(request, []);
  await resetProjectPanes(request, projectPath);
  await seedProjectPane(request, projectPath);
  const title = `Colori della pagina ${testInfo.repeatEachIndex}-${testInfo.retry}`;
  const option = `Grigio caldo ${testInfo.repeatEachIndex}-${testInfo.retry}`;

  const born = await request.post(`/api/boards/${board}/tasks`, { data: { text: title } });
  expect(born.ok(), await born.text()).toBe(true);
  taskId = ((await born.json()) as { id: string }).id;
  expect((await request.patch(`/api/boards/${board}/tasks/${taskId}`, { data: { status: 'in_progress' } })).ok()).toBe(true);
  expect((await request.post(`/api/test/tasks/${taskId}/bind-topic`, { data: { topicId } })).ok()).toBe(true);
  const agent = `/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/tasks/${taskId}`;
  const delivered = await request.patch(agent, { data: { status: 'review', summary: '**Cosa e perché**: a colour to choose.' } });
  expect(delivered.status(), await delivered.text()).toBe(200);
  // Asked after the delivery: a summary written after a question closes it.
  const asked = await request.post(`${agent}/comments`, { data: { content: 'Quale colore tengo?', options: ['Blu notte', option],
    human_ask_short: 'Quale colore tengo per la pagina?', human_ask_yes: 'La pagina prende il colore che scegli.' } });
  expect(asked.ok(), await asked.text()).toBe(true);
  expect(received(option)).toHaveLength(0);

  await page.goto('/');
  const projects = page.getByRole('button', { name: /sezione Progetti/ });
  if ((await projects.count()) > 0 && (await projects.getAttribute('aria-expanded')) === 'false') await projects.click();
  await projectRow(page, /Delivery/).click();
  await expect(page.getByTestId('project-window')).toBeVisible({ timeout: 15_000 });
  await (await openAddMenuItem(page, 'new-tab-create-kanban')).click();
  await page.getByTestId('kanban-board').locator(`[data-task-card="${taskId}"]`).getByText(title).click();
  const ask = page.getByTestId('task-detail-drawer').getByTestId('task-ask-box');
  await ask.getByTestId('open-question-option').filter({ hasText: option }).click();

  await expect.poll(() => received(option).length, { timeout: 15_000, message: 'the agent was handed the option' }).toBe(1);
  await testInfo.attach('after-the-press', { body: await page.screenshot(), contentType: 'image/png' });
});
