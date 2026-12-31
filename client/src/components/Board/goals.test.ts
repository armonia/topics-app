/** @covers KANBAN-GOAL-CARD-01 */
import { describe, expect, test } from 'bun:test';
import { goalsView, type PlanCard, type PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { NO_FILTERS } from './constants';
import { areaByTask, gatheredIds, goalCounts, goalState, groupCounts, goalsFromPlan, isLive, looksForCards, personQuestion, squaresByGoal, unversionedIds, versionByTask, waitsOnMachine, type Goal, type GoalForecast, overdueDays } from './goals';

const card = (id: string, status: PlanCard['status'], signals: PlanCard['signals'] = []): PlanCard =>
  ({ id, text: id, status, signals }) as PlanCard;
const milestone = (id: string, title: string, tasks: PlanCard[], status = 'open') => ({
  id, title, status, tasks,
  progress: { total: tasks.length, done: tasks.filter((t) => t.status === 'done').length },
});
const tree = {
  includeDone: true,
  projects: [{
    projectId: 'p', name: 'Project', unplaced: { tasks: [] },
    areas: [
      { id: 'a2', name: 'Server', position: 2, milestones: [milestone('m2', 'ship it ', [card('quiet', 'review'), card('closed', 'done')])] },
      {
        id: 'a1', name: 'Screens', position: 1,
        milestones: [milestone('m1', 'Ship it', [card('asks', 'review', ['stale'])]), milestone('m3', 'Old one', [card('other', 'todo')], 'done')],
      },
    ],
  }],
} as unknown as PlanTree;
const tasks = new Map([
  ['asks', { id: 'asks', waitOnPerson: { reason: 'question' } } as BoardTask],
  ['quiet', { id: 'quiet' } as BoardTask],
]);

describe('goals of the board', () => {
  test('one card per title of a project, the areas as its groups in their order', () => {
    const goals = goalsFromPlan(tree, tasks);
    expect(goals.map((g) => [g.title, g.done, g.total, g.closed])).toEqual([['Ship it', 1, 3, false], ['Old one', 0, 1, true]]);
    expect(goals[0]!.groups.map((g) => g.areaName)).toEqual(['Screens', 'Server']);
    expect(goals[0]!.waiting.map((t) => t.id)).toEqual(['asks']);
    expect(goals[0]!.attention.map((c) => c.id)).toEqual(['asks']);
  });

  test('the finished and the empty goals sink below the ones that move', () => {
    const area = tree.projects[0]!.areas[0]!;
    const three = { ...tree, projects: [{ ...tree.projects[0]!, areas: [{ ...area, milestones: [
      milestone('f', 'Finished', [card('x', 'done')]), milestone('e', 'Empty', []), milestone('o', 'Open', [card('y', 'todo')]),
    ] }] }] } as unknown as PlanTree;
    expect(goalsFromPlan(three, new Map()).map((g) => g.title)).toEqual(['Open', 'Empty', 'Finished']);
  });

  test('only a goal with something left, or waiting, takes room in the columns', () => {
    expect(isLive({ done: 1, total: 3, waiting: [], closed: false })).toBe(true);
    expect(isLive({ done: 3, total: 3, waiting: [], closed: false })).toBe(false);
    expect(isLive({ done: 0, total: 0, waiting: [], closed: false })).toBe(false);
    expect(isLive({ done: 3, total: 3, waiting: [{} as BoardTask], closed: false })).toBe(true);
    expect(isLive({ done: 1, total: 3, waiting: [], closed: true })).toBe(false);
  });

  test('the cards with no area are a group of their goal, and a goal made only of them shows', () => {
    const bigCards = new Map([['p', [
      { title: 'SHIP it', branches: [{ areaId: null, cards: [{ id: 'free', text: 'free', status: 'todo' }] }] },
      { title: 'Only free', branches: [{ areaId: null, cards: [{ id: 'shut', text: 'shut', status: 'done' }, { id: 'left', text: 'left', status: 'todo' }] }] },
    ]]]);
    const goals = goalsFromPlan(tree, tasks, bigCards);
    expect(goals.filter((g) => !g.closed).map((g) => [g.title, g.done, g.total]).sort()).toEqual([['Only free', 1, 2], ['Ship it', 1, 4]]);
    expect(goals.find((g) => g.title === 'Ship it')!.groups.map((g) => g.milestoneId)).toEqual(['m1', 'm2', null]);
    expect([...gatheredIds(goals, tasks)]).toEqual(expect.arrayContaining(['free', 'left', 'shut']));
  });

  test('done of total follows the forecast, which counts mother cards only', () => {
    const goal = goalsFromPlan(tree, tasks)[0]!;
    const forecast = { done: 1, total: 2, branches: [{ areaId: 'a1', done: 0, total: 1 }] } as GoalForecast;
    // No number until the server's: the tree's own counts sub-cards too.
    expect(goalCounts(undefined)).toBeNull();
    expect(goalCounts(null)).toBeNull();
    expect(groupCounts(goal.groups[0]!, undefined)).toBeNull();
    expect(goalCounts(forecast)).toEqual({ done: 1, total: 2 });
    expect(groupCounts(goal.groups[0]!, forecast)).toMatchObject({ done: 0, total: 1 });
    expect(groupCounts(goal.groups[1]!, forecast)).toBeNull();
  });

  test('every linked card leaves the columns but the ones that wait for the person', () => {
    expect([...gatheredIds(goalsFromPlan(tree, tasks), tasks)].sort()).toEqual(['closed', 'quiet']);
    expect(areaByTask(tree).get('quiet')).toBe('Server');
  });

  test('the date: not yet, failed, on time, late, finished', () => {
    const forecast: GoalForecast = { eta90: '2027-01-05T00:00:00Z', firstEta90: '2027-01-03T00:00:00Z', computedAt: null, failed: false, brake: null, trends: null };
    const goal = { done: 1, total: 3 };
    expect(goalState(goal, undefined).kind).toBe('computing');
    expect(goalState(goal, null).kind).toBe('unavailable');
    expect(goalState(goal, { ...forecast, eta90: null }).kind).toBe('no_pace');
    expect(goalState(goal, { ...forecast, failed: true }).kind).toBe('failed');
    expect(goalState(goal, forecast)).toMatchObject({ kind: 'late', lateHours: 48 });
    expect(goalState(goal, { ...forecast, firstEta90: forecast.eta90 }).kind).toBe('on_time');
    expect(goalState({ done: 3, total: 3 }, forecast).kind).toBe('finished');
    expect(goalState({ done: 0, total: 0 }, forecast).kind).toBe('empty');
  });
});

describe('what a goal card must not do', () => {
  test('an owner or a channel filter brings the cards back', () => {
    expect(looksForCards(NO_FILTERS)).toBe(false);
    expect(looksForCards({ ...NO_FILTERS, owners: ['me'] })).toBe(true);
    expect(looksForCards({ ...NO_FILTERS, channels: ['chat'] })).toBe(true);
  });

  const asking = (reason: string, detail?: string, humanAskClass: string | null = 'decision') =>
    personQuestion({ waitOnPerson: { reason, detail }, humanAskClass } as Parameters<typeof personQuestion>[0]);

  // Shapes taken from a live board, where these were printed under «waiting for you».
  test('only a question for the person is shown under a waiting card', () => {
    expect(asking('question', 'Which of the two layouts?')).toBe('Which of the two layouts?');
    expect(asking('human_ask', 'Is this sentence right?', 'visual')).toBe('Is this sentence right?');
  });

  test('never a note of the board, never money', () => {
    expect(asking('human_ask', 'Tetto della card: 8 tentativi, $5.21 spesi, ultima causa: in attesa')).toBeUndefined(); // allow-italian: the server's own text
    expect(asking('human_ask', 'Fase CI ferma: guarda il log.', null)).toBeUndefined(); // allow-italian: the server's own text
    expect(asking('human_ask', 'Audit is red', 'system')).toBeUndefined();
    expect(asking('question', 'Spend 12 $ more?')).toBeUndefined();
    expect(asking('waits', 'the review says merge, but the server holds it')).toBeUndefined();
    expect(asking('parked', 'the start failed')).toBeUndefined();
    expect(asking('review')).toBeUndefined();
  });
});

// The shape that broke the board on real data: a done sub-card under an open one.
test('the reduced plan reads like the whole one', () => {
  const mother = { ...card('mother', 'todo'), children: [card('child', 'done')] } as PlanCard;
  const whole = { includeDone: true, projects: [{ projectId: 'p', name: 'P', unplaced: { tasks: [card('free', 'todo')] }, areas: [{ id: 'a', name: 'A', position: 1, milestones: [
    milestone('m', 'G', [mother]), milestone('old', 'Old', [mother], 'done'),
  ] }] }] } as unknown as PlanTree;
  const [goal] = goalsFromPlan(goalsView(whole), new Map());
  expect([...new Set(goal!.cardIds)].sort()).toEqual(['child', 'mother']);
  expect(goal!.attention).toEqual([]);
  expect(goalsView(whole).projects[0]!.unplaced.tasks.map((c) => c.id)).toEqual(['free']);
});

describe('versions', () => {
  const held = (extra: Partial<BoardTask>) => new Map([['asks', { id: 'asks', ...extra } as BoardTask]]);

  test('a technical wait stays inside its version, marked; only a person takes a card out', () => {
    for (const extra of [
      { waitOnPerson: { reason: 'human_ask', detail: 'Land fermo: la coda non parte' } },
      { waitOnPerson: { reason: 'human_ask', detail: 'x' }, humanAskClass: 'system' },
      { waitOnPerson: { reason: 'review' }, waitsOn: { kind: 'proposal', why: 'landing' } },
      { waitsOn: { kind: 'time', why: 'ci' } },
      { status: 'review', reviewPlace: { section: 'moving', at: { key: 'board.review.at.checks' }, lands: true } },
    ] as Partial<BoardTask>[]) {
      const goals = goalsFromPlan(tree, held(extra));
      expect(gatheredIds(goals, held(extra)).has('asks')).toBe(true);
      expect(goals[0]!.waiting).toEqual([]);
      expect(goals[0]!.technical.map((t) => t.id)).toEqual(['asks']);
    }
    const person = held({ waitOnPerson: { reason: 'review' }, waitsOn: { kind: 'person', why: 'review' } });
    expect(gatheredIds(goalsFromPlan(tree, person), person).has('asks')).toBe(false);
    expect(waitsOnMachine(person.get('asks')!)).toBe(false);
    // What Review shows under what is up to the person is out of the version too, whatever note the machine left on it.
    const yours = held({ status: 'review', reviewPlace: { section: 'you', reason: { key: 'board.review.ask.approve', vars: {} }, lands: true }, waitOnPerson: { reason: 'human_ask', detail: 'Land fermo: la coda non parte' } }); // allow-italian: the server's own text
    expect(gatheredIds(goalsFromPlan(tree, yours), yours).has('asks')).toBe(false);
  });

  test('no version counts the open root cards of projects that use versions', () => {
    const goals = goalsFromPlan(tree, tasks);
    const card = (id: string, extra: Partial<BoardTask> = {}) => ({ id, projectId: 'p', status: 'todo', ...extra }) as BoardTask;
    const list = [card('loose'), card('shut', { status: 'done' }), card('step', { parentTaskId: 'loose' }),
      card('quiet'), card('other'), card('elsewhere', { projectId: 'q' })];
    expect([...unversionedIds(goals, list)]).toEqual(['loose']);
    expect(versionByTask(goals).get('quiet')).toBe('Ship it');
    expect(versionByTask(goals).get('other')).toBe('Old one');
  });

  test('a review that waits for another card stays inside, and so does a queued or parked one, all marked', () => {
    for (const extra of [
      { status: 'review', waitOnPerson: { reason: 'review' }, waitsOn: { kind: 'cards', cards: [] } },
      { status: 'todo', waitsOn: { kind: 'cards', cards: [] } },
      { status: 'backlog', waitsOn: { kind: 'cards', cards: [] } },
      { status: 'backlog', waitsOn: { kind: 'time' } },
    ] as Partial<BoardTask>[]) {
      const goals = goalsFromPlan(tree, held(extra));
      expect(gatheredIds(goals, held(extra)).has('asks')).toBe(true);
      expect(goals[0]!.waiting).toEqual([]);
      expect(goals[0]!.technical.map((t) => t.id)).toEqual(['asks']);
    }
  });

  test('a version made only of cards with no area carries its date and its end', () => {
    const free = { areaId: null, cards: [{ id: 'free', text: 'free', status: 'todo' }] };
    const bigCards = new Map([['p', [
      { title: 'Dated', targetDate: '2026-07-01', branches: [free] },
      { title: 'Shut', closed: true, branches: [{ ...free, cards: [{ id: 'gone', text: 'gone', status: 'todo' }] }] },
      // One with milestones: they say it, not the leftover row.
      { title: 'Ship it', closed: true, branches: [] },
    ]]]);
    const goals = goalsFromPlan(tree, tasks, bigCards);
    expect(goals.find((g) => g.title === 'Dated')!.targetDate).toBe('2026-07-01');
    expect(goals.find((g) => g.title === 'Shut')!.closed).toBe(true);
    expect(goals.find((g) => g.title === 'Ship it')!.closed).toBe(false);
    expect(gatheredIds(goals, tasks).has('gone')).toBe(false);
  });
});

/** @covers KANBAN-108 */
describe('squaresByGoal', () => {
  const goal = (key: string, cardIds: string[]) => ({ key, cardIds }) as Goal;
  const list = ['a', 'b', 'c', 'd'].map((id) => ({ id }) as BoardTask);

  test('a gathered card has its form in the first version that holds it; a card in its column is an echo there', () => {
    const squares = squaresByGoal([goal('one', ['a', 'b', 'b']), goal('two', ['b', 'c', 'filtered'])], list, new Set(['a', 'b']));
    expect(squares.get('one')!.tasks.map((t) => t.id)).toEqual(['a', 'b']);
    expect([...squares.get('one')!.echo]).toEqual([]);
    expect(squares.get('two')!.tasks.map((t) => t.id)).toEqual(['b', 'c']);
    expect([...squares.get('two')!.echo]).toEqual(['b', 'c']);
  });

  test('every gathered card has exactly one form', () => {
    const gathered = new Set(['a', 'b', 'c']);
    const squares = squaresByGoal([goal('one', ['a', 'b']), goal('two', ['b', 'c'])], list, gathered);
    const forms = [...squares.values()].flatMap(({ tasks, echo }) => tasks.filter((t) => !echo.has(t.id)).map((t) => t.id));
    expect(forms.sort()).toEqual([...gathered].sort());
  });
});

/** @covers KANBAN-108 */
describe('overdueDays', () => {
  const now = new Date(2026, 11, 31, 6, 30);
  test('a planned day that has gone by says by how many calendar days', () => {
    expect(overdueDays('2026-11-14', now)).toBe(47);
    expect(overdueDays('2026-12-30', now)).toBe(1);
  });
  test('today and the days to come are not late', () => {
    expect(overdueDays('2026-12-31', now)).toBe(0);
    expect(overdueDays('2027-01-09', now)).toBe(0);
    expect(overdueDays('', now)).toBe(0);
  });
});
