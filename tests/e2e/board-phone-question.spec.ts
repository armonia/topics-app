/**
 * On a narrow screen the question of a card in review never lies on what answers
 * the card. The question box, the reply field, Approve, Send back and every
 * choice are in view or reached by scrolling, keyboard shut and up (a shorter
 * viewport stands for the keyboard). On open, keyboard shut, the reply field and
 * the two buttons are in view without any scroll.
 *
 * The card has a long «done when» line, as real ones do: the floating composer
 * is then taller than the room the head leaves to the thread.
 *
 * @covers KANBAN-161
 */
import { test, expect, type APIRequestContext, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { projectIdForPath } from '../../shared/board';

hermetic(test);
test.use({ hasTouch: true, isMobile: true });

const projectRoot = canonicalTmpDir('e2e-phone-question');
const projectPath = `${projectRoot}/Disco`;
const projectId = projectIdForPath(projectPath);
const tasks: string[] = [];
let topicId = '';

const TITLE = 'Disco del Mac sopra il 10% libero: cosa fare delle copie di lavoro non unite o non salvate';
const BAR = 'Disco del Mac sopra il 10% libero in due misure a 24 ore di distanza, senza togliere copie con lavoro non unito o non salvato senza il sì di Attilio';
const SUMMARY = [
  '**Cosa e perché**: liberati 21 GB senza perdere lavoro, ma il disco è ancora sotto il 10% libero e le copie da sole non bastano.',
  '**Prova**: due misure allegate.',
  '**Come verificarlo tu**: nessun gesto.',
  '**Rischio e come si annulla**: la cartella sparisce, il ramo resta.',
  '**Decisione**: togliere le copie ferme.',
].join('\n');
const SHORT_QUESTION = 'Tolgo le copie ferme?';
const LONG_QUESTION = 'Posso togliere le copie di lavoro ferme e senza modifiche non salvate? Il ramo con il lavoro resta, la cartella sparisce per sempre; consiglio solo le 175 senza file esclusi, perché nelle altre ci sono render e file che nessuno ha copiato altrove e che non si possono rifare.';
const OPTIONS = [
  'Togli le 175, 10 GB (consigliata)',
  'Anche le altre 44: +8 GB, perdo 4 GB di render e file',
  'Prima copiami i render sul PC, poi togli tutto',
  'Non togliere niente',
];
const SIZES = [
  { width: 375, height: 667, keyboard: 260 },
  { width: 390, height: 844, keyboard: 335 },
  { width: 768, height: 1024, keyboard: 335 },
];

async function seed(request: APIRequestContext, long: boolean): Promise<string> {
  const born = await request.post(`/api/boards/${projectId}/tasks`, { data: { text: TITLE, bar: BAR } });
  expect(born.ok(), await born.text()).toBe(true);
  const { id } = (await born.json()) as { id: string };
  tasks.push(id);
  expect((await request.patch(`/api/boards/${projectId}/tasks/${id}`, { data: { status: 'in_progress' } })).ok()).toBe(true);
  expect((await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId } })).ok()).toBe(true);
  const agent = `/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/tasks/${id}`;
  const delivered = await request.patch(agent, { data: { status: 'review', summary: SUMMARY, humanAsk: long ? LONG_QUESTION : SHORT_QUESTION } });
  expect(delivered.status(), await delivered.text()).toBe(200);
  if (long) {
    const asked = await request.post(`${agent}/comments`, { data: { content: LONG_QUESTION, options: OPTIONS } });
    expect(asked.ok(), await asked.text()).toBe(true);
  }
  return id;
}

/**
 * True when some scroll position shows the element with its centre and the
 * middle of its four sides under the finger: nothing lies on it.
 */
function reachable(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    for (const block of ['nearest', 'end', 'center', 'start'] as const) {
      el.scrollIntoView({ block, inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const points = [[x, y], [x, r.top + 4], [x, r.bottom - 4], [r.left + 4, y], [r.right - 4, y]];
      if (points.every(([px, py]) => el.contains(document.elementFromPoint(px!, py!)))) return true;
    }
    return false;
  });
}

/** The same five points, read where the element stands: no scroll. */
function inView(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const points = [[x, y], [x, r.top + 4], [x, r.bottom - 4], [r.left + 4, y], [r.right - 4, y]];
    return points.every(([px, py]) => el.contains(document.elementFromPoint(px!, py!)));
  });
}

const rect = (target: Locator) => target.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return [Math.round(r.top), Math.round(r.bottom)];
});

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  topicId = (await createTopic(request, 'Disco', { projectPath })).id;
});

test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, projectId, id);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(projectRoot);
});

for (const long of [false, true]) {
  for (const size of SIZES) {
    for (const up of [false, true]) {
      const name = `${long ? 'long question, 4 choices' : 'short question'} at ${size.width}, keyboard ${up ? 'up' : 'shut'}`;
      test(`KANBAN-161: ${name}: nothing lies on what answers the card`, async ({ page, request }, testInfo) => {
        test.info().annotations.push({ type: 'spec', description: 'KANBAN-161' });
        const id = await seed(request, long);
        await page.setViewportSize({ width: size.width, height: size.height - (up ? size.keyboard : 0) });
        await page.goto(`/task/${id}`);
        const drawer = page.getByTestId('task-detail-drawer');
        const ask = drawer.getByTestId('task-ask-box');
        await expect(ask).toContainText(long ? LONG_QUESTION : SHORT_QUESTION);
        const dock = drawer.getByTestId('task-ask-dock');
        const answers = {
          field: drawer.getByTestId('task-reply-input'),
          approve: drawer.getByTestId('task-approve'),
          sendBack: drawer.getByTestId('task-send-back'),
        };
        const inside: Record<string, Locator> = { other: ask.getByTestId('open-question-other') };
        if (long) for (const [i, option] of OPTIONS.entries()) inside[`choice${i + 1}`] = ask.getByRole('button', { name: option.replace(' (consigliata)', '') });
        // The drawer slides in and the composer is measured after it draws: wait for a layout that holds.
        let last = '';
        await expect.poll(async () => {
          const now = JSON.stringify([await rect(dock), await rect(answers.approve), await rect(answers.field)]);
          const same = now === last;
          last = now;
          return same;
        }, { intervals: [400] }).toBe(true);

        const measured: Record<string, unknown> = { dock: await rect(dock), box: await rect(ask) };
        for (const [what, target] of Object.entries(answers)) measured[what] = await rect(target);
        await testInfo.attach('opened', { body: await page.screenshot({ path: testInfo.outputPath('opened.png') }), contentType: 'image/png' });
        if (!up) for (const [what, target] of Object.entries(answers)) expect.soft(await inView(target), `${what} in view on open ${JSON.stringify(measured)}`).toBe(true);
        for (const [what, target] of Object.entries({ ...inside, ...answers })) {
          expect.soft(await reachable(target), `${what} reachable ${JSON.stringify(measured)}`).toBe(true);
        }
        console.log(`MEASURE ${testInfo.project.name} ${name} ${JSON.stringify(measured)}`);
      });
    }
  }
}
