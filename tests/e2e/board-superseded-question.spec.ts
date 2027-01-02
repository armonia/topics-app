/**
 * A press on a question a newer one replaced runs nothing and says so, from the
 * two places where a person can still make it: the drawer (a bare yes, which
 * merges, or a board label written by hand) and a card not redrawn yet (the land
 * label, which runs the card's own land). The page is held on the old question
 * by withholding its reads and live updates.
 *
 * The agent asks AFTER its delivery: a summary written after a question closes it.
 *
 * @covers OUTBOUND-03
 */
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic, resetPaneStore } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { boardIdFor } from './helpers/board-project';
import { openSceneBoard } from './helpers/board-scene';

hermetic(test);
test.describe.configure({ timeout: 120_000 });

const repo = canonicalTmpDir('e2e-superseded-question');
const board = boardIdFor(repo);
const SUPERSEDED = 'Non è partito niente: hai risposto a una domanda superata da una più nuova';
const tasks: string[] = [];
const topics: string[] = [];
let projectId = '';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.email=e2e@test', '-c', 'user.name=e2e', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });

test.beforeAll(async ({ request }) => {
  mkdirSync(repo, { recursive: true });
  writeFileSync(`${repo}/package.json`, JSON.stringify({ name: 'e2e-superseded' }));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  const res = await request.post('/api/projects', { data: { name: `e2e-superseded-${Date.now()}`, path: repo } });
  expect(res.ok(), await res.text()).toBe(true);
  projectId = ((await res.json()) as { id: string }).id;
});

test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, board, id);
  for (const id of topics) await deleteTopic(request, id);
  removeTmpDir(repo);
});

/** A card delivered to review, and the door its agent asks from. `branch`: it has work to merge. */
async function delivered(request: APIRequestContext, title: string, branch = false) {
  const topic = (await createTopic(request, title, { projectPath: repo })).id;
  topics.push(topic);
  if (branch) {
    const made = await request.post('/api/worktrees', { data: { project_id: projectId, mode: 'branch', base_ref: 'main' } });
    expect(made.status(), await made.text()).toBe(202);
    const { id } = (await made.json()) as { id: string };
    let path = '';
    await expect.poll(async () => {
      const row = (await (await request.get(`/api/worktrees/${id}`)).json()) as { status: string; absPath: string };
      path = row.absPath;
      return row.status;
    }, { timeout: 30_000 }).toBe('ready');
    writeFileSync(`${path}/change.txt`, `${title}\n`);
    git(path, ['add', '-A']);
    git(path, ['commit', '-q', '-m', 'change']);
    expect((await request.patch(`/api/topics/${topic}`, { data: { worktreeId: id } })).ok()).toBe(true);
  }
  const born = await request.post(`/api/boards/${board}/tasks`, { data: { text: title } });
  expect(born.ok(), await born.text()).toBe(true);
  const task = ((await born.json()) as { id: string }).id;
  tasks.push(task);
  const detail = `/api/boards/${board}/tasks/${task}`;
  expect((await request.patch(detail, { data: { status: 'in_progress' } })).ok()).toBe(true);
  expect((await request.post(`/api/test/tasks/${task}/bind-topic`, { data: { topicId: topic } })).ok()).toBe(true);
  const agent = `/api/sessions/${encodeURIComponent(`topic:${topic.slice(0, 8)}`)}/tasks/${task}`;
  expect((await request.patch(agent, { data: { status: 'review', summary: '**Cosa e perché**: a change.' } })).status()).toBe(200);
  return {
    task, detail,
    ask: async (content: string, options: string[]) => {
      const res = await request.post(`${agent}/comments`, { data: { content, options, humanAskShort: content, humanAskYes: 'La versione entra.' } });
      expect(res.ok(), await res.text()).toBe(true);
    },
    status: async () => ((await (await request.get(detail)).json()) as { task: { status: string } }).task.status,
    /** 404 until a land of this card is ordered. */
    lands: async () => (await request.get(`${detail}/land`)).status(),
  };
}

/** Withholds the board's reads and live updates while `on`; any write ends it. */
async function hold(page: Page) {
  const held = { on: false };
  await page.routeWebSocket(/\/ws(\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => { if (!held.on) socket.send(message); });
  });
  await page.route((url) => /^\/api\/(all-)?boards\/.*tasks/.test(url.pathname), (route) => {
    if (route.request().method() === 'POST') held.on = false;
    return held.on ? route.abort() : route.continue();
  });
  return held;
}

const shot = async (page: Page, name: string) =>
  test.info().attach(name, { body: await page.screenshot({ path: test.info().outputPath(`${name}.png`) }), contentType: 'image/png' });

for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`at ${size.width}: in the drawer, a yes or a label on a replaced question runs nothing`, async ({ page, request }) => {
    test.info().annotations.push({ type: 'spec', description: 'OUTBOUND-03' });
    await resetPaneStore(request, []);
    const card = await delivered(request, `Nel pannello ${size.width}-${test.info().retry}`);
    await card.ask('Unisco la prima versione?', ['Sì', 'Non adesso']);
    const held = await hold(page);
    // Opened at its own width: a drawer narrowed afterwards is photographed at the end, not asserted.
    await page.setViewportSize(size);
    await openSceneBoard(page, 'all');
    await page.getByTestId('kanban-board').locator(`[data-task-card="${card.task}"]`).getByText(`Nel pannello ${size.width}-${test.info().retry}`).click();
    const drawer = page.getByTestId('task-detail-drawer');
    await expect(drawer).toBeVisible({ timeout: 15_000 });
    const box = drawer.getByTestId('task-ask-box');
    await shot(page, `open-${size.width}`);
    await expect(box).toContainText('Unisco la prima versione?', { timeout: 15_000 });
    held.on = true;
    await card.ask('Unisco la seconda versione?', ['Sì', 'Non adesso']);
    await shot(page, `before-${size.width}`);

    await box.getByTestId('open-question-option').filter({ hasText: 'Sì' }).click();
    const said = drawer.getByTestId('task-answer-stale').last();
    // A choice leaves 8 seconds after the press (`HOLD_MS`): only then can the server say the question is over.
    await expect(said).toHaveText(SUPERSEDED, { timeout: 20_000 });
    await expect(said, 'the sentence is in view, whole').toBeInViewport({ ratio: 1 });
    await expect(box).toContainText('seconda versione', { timeout: 15_000 });
    expect(await card.status(), 'the yes merged nothing').toBe('review');
    await shot(page, `after-${size.width}`);
    // Below 768px the question box sits over the field (seen before this change, cured on its own branch).
    if (size.width < 768) return;

    // A label written by hand under a question replaced meanwhile.
    held.on = true;
    await card.ask('Unisco la terza versione?', ['Sì', 'Non adesso']);
    await drawer.getByTestId('task-reply-input').fill('Landa su main');
    await drawer.getByTestId('task-composer-submit').click();
    await expect(box).toContainText('terza versione', { timeout: 15_000 });
    await expect(said).toHaveText(SUPERSEDED);
    await expect(said).toBeInViewport({ ratio: 1 });
    expect([await card.status(), await card.lands()], 'no land was ordered').toEqual(['review', 404]);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, 'narrowed-from-1440');
  });
}

test('a card not redrawn yet: «Landa su main» of a replaced question orders no land', async ({ page, request }) => {
  test.info().annotations.push({ type: 'spec', description: 'OUTBOUND-03' });
  await resetPaneStore(request, []);
  const card = await delivered(request, `Card ferma ${test.info().retry}`, true);
  await card.ask('Unisco questa versione della pagina?', ['Landa su main', 'Non adesso']);
  const held = await hold(page);
  await openSceneBoard(page, 'all');
  const face = page.getByTestId('kanban-board').locator(`[data-task-card="${card.task}"]`);
  const button = face.getByTestId('review-answers').getByRole('button', { name: /Landa su main/ });
  await expect(button).toBeVisible({ timeout: 30_000 });
  held.on = true;
  await card.ask('Unisco la versione che è cambiata?', ['Landa su main', 'Non adesso']);
  await shot(page, 'card-before');
  // The land cannot be undone: the card holds it for a few seconds before it leaves, with the question seen now.
  const sent = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/tasks/${card.task}/land`), { timeout: 30_000 });
  await button.click();
  expect((await sent).status()).toBe(409);
  await expect(face).toContainText(SUPERSEDED);
  expect([await card.status(), await card.lands()], 'no land was ordered').toEqual(['review', 404]);
  await shot(page, 'card-after');
});
