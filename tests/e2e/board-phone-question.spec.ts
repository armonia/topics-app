/**
 * A card in review on a phone: one scroller, opened on the question, with the
 * buttons and the field standing at the foot, status and Close fixed on top.
 * «In view» is read where things stand on open, keyboard shut and up: only the
 * answers past the bar and the head may ask for a scroll. The keyboard is the
 * one iOS reports (focus in the field, a shorter visual viewport), so the app
 * takes the room and drops its bottom row by its own means. From 768 up
 * nothing changes.
 *
 * Shots and wide rectangles go to PHONE_SHOTS (default `out-phone-shots`).
 * PHONE_WIDE_BASE, the folder of a run without the change, makes the 768
 * rectangles of this run be compared with that one's, to the point.
 *
 * @covers KANBAN-161
 * @covers KEYBOARD-01
 */
import { test, expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hermetic } from './fixtures/hermetic';
import { createTopic, deleteTask, deleteTopic } from './helpers/api-fixtures';
import { canonicalTmpDir, removeTmpDir } from './helpers/file-project';
import { testServerEnv } from './helpers/test-server';
import { projectIdForPath } from '../../shared/board';

hermetic(test);
test.use({ hasTouch: true, isMobile: true });

const projectRoot = canonicalTmpDir('e2e-phone-question');
const projectPath = `${projectRoot}/Disco`;
const projectId = projectIdForPath(projectPath);
const preview = `${testServerEnv().TOPICS_HOME}/media/e2e-phone-question.svg`;
const shots = process.env.PHONE_SHOTS ?? 'out-phone-shots';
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
const SHORT_QUESTION = 'Tolgo le copie ferme da giorni?';
const LONG_QUESTION = 'Posso togliere le copie di lavoro ferme e senza modifiche non salvate? Il ramo con il lavoro resta, la cartella sparisce per sempre; consiglio solo le 175 senza file esclusi, perché nelle altre ci sono render e file che nessuno ha copiato altrove e che non si possono rifare.';
const OPTIONS = [
  'Togli le 175, 10 GB (consigliata)',
  'Anche le altre 44: +8 GB, perdo 4 GB di render e file',
  'Prima copiami i render sul PC, poi togli tutto',
  'Non togliere niente',
];
const SIZES = [
  { width: 375, height: 667, keyboard: 260, answers: 2 },
  { width: 390, height: 844, keyboard: 335, answers: 3 },
  { width: 768, height: 1024, keyboard: 335, answers: 4 },
  { width: 1440, height: 900, keyboard: 0, answers: 4 },
  { width: 3440, height: 1440, keyboard: 0, answers: 4 },
];

async function seed(request: APIRequestContext, long: boolean, final: boolean): Promise<string> {
  const born = await request.post(`/api/boards/${projectId}/tasks`, { data: { text: TITLE, bar: BAR } });
  expect(born.ok(), await born.text()).toBe(true);
  const { id } = (await born.json()) as { id: string };
  tasks.push(id);
  expect((await request.patch(`/api/boards/${projectId}/tasks/${id}`, { data: { status: 'in_progress', previewImage: preview } })).ok()).toBe(true);
  expect((await request.post(`/api/test/tasks/${id}/bind-topic`, { data: { topicId } })).ok()).toBe(true);
  const agent = `/api/sessions/${encodeURIComponent(`topic:${topicId.slice(0, 8)}`)}/tasks/${id}`;
  const delivered = await request.patch(agent, { data: { status: 'review', summary: SUMMARY, humanAsk: long ? LONG_QUESTION : SHORT_QUESTION, ...(final ? { humanAskClass: 'irreversible', humanAskShort: 'Tolgo le copie di lavoro ferme?', humanAskYes: 'Le 175 copie spariscono, i rami restano.', humanAskOptions: OPTIONS } : {}) } });
  expect(delivered.status(), await delivered.text()).toBe(200);
  // The class lives on the delivery's own question: that one brings its answers with it, no comment asks again.
  if (long && !final) {
    const asked = await request.post(`${agent}/comments`, { data: { content: LONG_QUESTION, options: OPTIONS, humanAskShort: 'Tolgo le copie di lavoro ferme?', humanAskYes: 'Le 175 copie spariscono, i rami restano.' } });
    expect(asked.ok(), await asked.text()).toBe(true);
  }
  return id;
}

/** Nothing lies on the element where it stands: its centre and the middle of its four sides, no scroll. */
function inView(target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const points = [[x, y], [x, r.top + 4], [x, r.bottom - 4], [r.left + 4, y], [r.right - 4, y]];
    return r.height > 0 && points.every(([px, py]) => el.contains(document.elementFromPoint(px!, py!)));
  });
}

/** True when some scroll position shows the element with nothing on it. */
async function reachable(target: Locator): Promise<boolean> {
  for (const block of ['nearest', 'end', 'center', 'start'] as const) {
    await target.evaluate((el, b) => el.scrollIntoView({ block: b, inline: 'nearest' }), block);
    if (await inView(target)) return true;
  }
  return false;
}

const rect = (target: Locator) => target.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
});

/** The vertical scrollers of the drawer that have something to scroll. */
const scrollers = (drawer: Locator) => drawer.evaluate((el) => [...el.querySelectorAll<HTMLElement>('*')]
  .filter((e) => e.tagName !== 'TEXTAREA' && e.clientHeight > 0 && e.scrollHeight > e.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(e).overflowY))
  .map((e) => e.dataset.testid ?? e.className));

/** The software keyboard, as iOS reports it: the page keeps its size, the visual viewport loses the keys. */
const raiseKeyboard = (page: Page, left: number) => page.evaluate((height) => {
  const vv = window.visualViewport!;
  Object.defineProperty(vv, 'height', { configurable: true, value: height });
  vv.dispatchEvent(new Event('resize'));
}, left);

/**
 * The answers not whole in view (under the foot, or under the sign that rides on it)
 * against what the sign says. `short` is how many points the first one misses.
 */
const answersUnder = (drawer: Locator) => drawer.evaluate((root) => {
  const sign = root.querySelector('[data-testid="task-answers-below"]');
  const limit = (sign ?? root.querySelector('[data-testid="task-thread-dropzone"]')!).getBoundingClientRect().top;
  const answers = [...root.querySelectorAll('[data-testid="task-ask-box"] [data-answer-option]')].map((a) => a.getBoundingClientRect().bottom);
  return {
    said: Number(sign?.textContent?.match(/\d+/)?.[0] ?? 0),
    hidden: answers.filter((bottom) => bottom > limit + 0.5).length,
    short: Math.ceil((answers[0] ?? 0) - limit),
  };
});

/** Status and Close stay on top, wherever the thread is. */
async function topStays(drawer: Locator, when: string): Promise<void> {
  for (const id of ['task-status-chip', 'task-detail-close']) expect.soft(await inView(drawer.getByTestId(id)), `${id} in view ${when}`).toBe(true);
}

async function shoot(page: Page, name: string, height: number): Promise<void> {
  const clip = { x: 0, y: 0, width: page.viewportSize()!.width, height };
  await page.screenshot({ path: `${shots}/${name}-light.png`, clip });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await page.screenshot({ path: `${shots}/${name}-dark.png`, clip });
  await page.emulateMedia({ colorScheme: 'light' });
}

test.beforeAll(async ({ request }) => {
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(shots, { recursive: true });
  mkdirSync(`${testServerEnv().TOPICS_HOME}/media`, { recursive: true });
  writeFileSync(preview, '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="#1f2937"/><text x="24" y="60" font-size="22" fill="#f9fafb">Schermo di consegna</text><rect x="24" y="100" width="432" height="160" rx="10" fill="#374151"/></svg>');
  topicId = (await createTopic(request, 'Disco', { projectPath })).id;
});

test.afterAll(async ({ request }) => {
  for (const id of tasks) await deleteTask(request, projectId, id);
  if (topicId) await deleteTopic(request, topicId);
  removeTmpDir(projectRoot);
});

// A question whose answer cannot be taken back carries a warning more, and it is the one where a covered answer costs most.
for (const [long, final] of [[false, false], [true, false], [true, true]] as const) {
  for (const size of SIZES) {
    for (const up of size.keyboard ? [false, true] : [false]) {
      const phone = size.width < 768;
      const shape = `${final ? 'final' : long ? 'long' : 'short'}${up ? '-keyboard' : ''}`;
      test(`KANBAN-161: ${shape} question at ${size.width}: ${phone ? 'the bar and the question are in view on open' : 'the wide drawer is as it was'}`, async ({ page, request }, testInfo) => {
        test.info().annotations.push({ type: 'spec', description: 'KANBAN-161' });
        const id = await seed(request, long, final);
        await page.emulateMedia({ colorScheme: 'light' });
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(`/task/${id}`);
        const drawer = page.getByTestId('task-detail-drawer');
        const ask = drawer.getByTestId('task-ask-box');
        await expect(ask).toContainText(long ? LONG_QUESTION : SHORT_QUESTION);
        const scroller = drawer.getByTestId('task-conversation-scroll');
        const bar = {
          approve: drawer.getByTestId('task-approve'),
          sendBack: drawer.getByTestId('task-send-back'),
          field: drawer.getByTestId('task-reply-input'),
        };
        const question = ask.getByText(long ? LONG_QUESTION : SHORT_QUESTION);
        const choices = ask.locator('[data-answer-option]');
        if (long) await expect(choices).toHaveCount(OPTIONS.length);
        // The drawer slides in and the foot is measured after it draws: wait for a layout that holds.
        const settled = async () => {
          let last = '';
          await expect.poll(async () => {
            const now = JSON.stringify([await rect(ask), await rect(bar.approve), await rect(bar.field)]);
            const same = now === last;
            last = now;
            return same;
          }, { intervals: [400] }).toBe(true);
        };
        await settled();
        const visible = size.height - (up ? size.keyboard : 0);
        if (up) {
          await bar.field.tap();
          await expect(bar.field).toBeFocused();
          await raiseKeyboard(page, visible);
          await expect(page.locator('html[data-keyboard="open"]')).toHaveCount(1);
          if (phone) await expect(page.getByTestId('mobile-chrome-bar')).toHaveCount(0);
          await settled();
        }
        await shoot(page, `${size.width}-${shape}-${testInfo.project.name}`, visible);

        if (!phone) {
          const parts: Record<string, Locator> = {
            head: drawer.getByTestId('task-brief-header'), cap: drawer.getByTestId('task-head-cap'), scroller, ask,
            evidence: drawer.getByTestId('delivery-evidence'), dock: drawer.getByTestId('task-decision-dock'), ...bar,
          };
          const measured: Record<string, number[]> = {};
          for (const [what, target] of Object.entries(parts)) measured[what] = await rect(target);
          const file = `wide-${testInfo.project.name}-${shape}.json`;
          writeFileSync(`${shots}/${file}`, JSON.stringify(measured));
          if (process.env.PHONE_WIDE_BASE) expect(measured).toEqual(JSON.parse(readFileSync(`${process.env.PHONE_WIDE_BASE}/${file}`, 'utf8')));
          await expect(scroller.getByTestId('task-brief-header')).toHaveCount(0);
          await expect(drawer.getByTestId('task-answers-below')).toHaveCount(0);
          await expect(drawer.getByTestId('questions-deck-more')).toHaveCount(0);
          return;
        }

        const measured: Record<string, unknown> = { scroller: await rect(scroller), ask: await rect(ask) };
        for (const [what, target] of Object.entries(bar)) measured[what] = await rect(target);
        const where = JSON.stringify(measured);
        // The bar: every piece whole on open, keyboard up included.
        for (const [what, target] of Object.entries(bar)) expect.soft(await inView(target), `${what} in view on open ${where}`).toBe(true);
        const commands = drawer.getByTestId('task-review-actions').locator('button');
        const tops: number[] = [];
        for (const command of await commands.all()) {
          expect.soft(await inView(command), `${await command.innerText()} in view on open ${where}`).toBe(true);
          tops.push((await rect(command))[1]!);
        }
        expect.soft(new Set(tops).size, `the commands on one row ${tops}`).toBe(1);
        await topStays(drawer, 'on open');

        // The question first, in at most four lines.
        const gap = (await rect(ask))[1]! - (await rect(scroller))[1]!;
        // A thread with too little under the question ends before it gets there: then it stands at its end.
        const atEnd = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2);
        expect.soft(gap >= 0 && (gap <= 12 || atEnd), `the question on top, ${gap} px under the edge`).toBe(true);
        expect.soft(await inView(question), `question in view on open ${where}`).toBe(true);
        if (final) {
          // Said once, wherever it stands: on its own line, or before the question while typing.
          const warnings = [ask.getByTestId('cannot-undo'), ask.getByTestId('questions-deck-warning')];
          const shown = await Promise.all(warnings.map(async (w) => (await w.isVisible()) && inView(w)));
          expect.soft(shown, `the warning in view once ${where}`).toEqual(up ? [false, true] : [true, false]);
        }
        if (long) {
          const lines = await question.evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight));
          expect.soft(lines, 'the lines the question keeps').toBeLessThanOrEqual(up ? 2.2 : 4.2);
          if (!up) await expect.soft(drawer.getByTestId('questions-deck-more')).toBeInViewport();
          const under = await answersUnder(drawer);
          expect.soft(under.said, `the sign counts the answers not in view ${where}`).toBe(under.hidden);
          if (up) {
            expect.soft(under.short, `points the first answer misses with the keyboard up ${where}`).toBeLessThanOrEqual(0);
            expect.soft(await inView(choices.first()), `first answer in view with the keyboard up ${where}`).toBe(true);
          } else {
            expect.soft(OPTIONS.length - under.hidden, `answers whole on open ${where}`).toBeGreaterThanOrEqual(final ? size.answers - 1 : size.answers);
          }
        }

        // Every answer whole inside its button, and the advice said once.
        if (long) for (const [i, choice] of (await choices.all()).entries()) {
          const spill = await choice.evaluate((el) => {
            const words = document.createRange();
            words.selectNodeContents(el);
            const inner = words.getBoundingClientRect();
            const box = el.getBoundingClientRect();
            return Math.round(Math.max(box.left - inner.left, inner.right - box.right, inner.bottom - box.bottom));
          });
          expect.soft(spill, `answer ${i + 1} inside its button`).toBeLessThanOrEqual(0);
          expect.soft(((await choice.innerText()).match(/consigliat/g) ?? []).length, `answer ${i + 1} says «consigliata» once at most`).toBeLessThanOrEqual(1);
        }

        // One scroller, whatever the drawer holds.
        expect.soft((await scrollers(drawer)).filter((name) => name !== 'task-conversation-scroll'), 'no box scrolls inside another').toEqual([]);
        // The proof whole in the content, or not at all.
        for (const shot of await drawer.getByTestId('delivery-evidence').locator('img').all()) {
          const [, , width, height] = await rect(shot);
          expect.soft(Math.abs(height! - width! * 0.625), `proof ${width}x${height}`).toBeLessThanOrEqual(2);
        }
        // «Done when» is one line, and opens on a tap.
        const done = drawer.getByTestId('task-head-bar');
        const folded = up ? 0 : (await rect(done))[3]!;
        if (up) await expect.soft(done, '«done when» leaves its room to the answers while typing').toBeHidden();
        else expect.soft(folded, '«done when» on one line').toBeLessThanOrEqual(24);
        // What the buttons decide is said on open, and gives its room to the answers while typing.
        if (long) {
          const aside = drawer.getByTestId('task-delivery-aside');
          if (up) await expect.soft(aside, 'the line over the buttons leaves its room while typing').toBeHidden();
          else await expect.soft(aside, 'the line over the buttons in view on open').toBeInViewport({ ratio: 1 });
        }

        // At the end of the answers the sign is gone, and the top has not moved.
        if (long) {
          await choices.last().evaluate((el) => el.scrollIntoView({ block: 'start' }));
          await expect.soft(drawer.getByTestId('task-answers-below'), 'nothing left below').toHaveCount(0);
        }
        await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await topStays(drawer, 'at the end of the thread');

        // Past the bar a scroll is enough: every answer, the title of the head, the whole question.
        if (long) for (const [i, choice] of (await choices.all()).entries()) expect.soft(await reachable(choice), `answer ${i + 1} reachable`).toBe(true);
        expect.soft(await reachable(ask.getByTestId('open-question-other')), 'free answer reachable').toBe(true);
        expect.soft(await reachable(drawer.getByTestId('task-brief-header').getByText(TITLE)), 'title reachable').toBe(true);
        if (long && !up) {
          const short = (await rect(question))[3]!;
          await drawer.getByTestId('questions-deck-more').click();
          await expect.poll(async () => (await rect(question))[3]!).toBeGreaterThan(short);
        }
        if (up) return;
        await done.click();
        await expect.poll(async () => (await rect(done))[3]!).toBeGreaterThan(folded);
      });
    }
  }
}
