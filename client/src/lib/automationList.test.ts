/** @covers AGENTS-ONE-DOOR-02, PERSON-SIG-16 */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createCronRouter } from '../../../server/routes/cron';
import { automationList, groupItems, heldBy, matchesItem, needsLook, saysJobError, upNext, waitsForJarvisList, type ListSources } from './automationList';
import { blankRow, readCronJobs, withCronJobs } from './automations';
import RECORDED from '../../../tests/fixtures/jarvis-cron-list.json';
import { jobAuthor, scheduledJobsApi, shownVersion, type ScheduledJob } from './scheduledJobs';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const job = (id: string, over: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id, name: id, projectId: null, schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' }, action: { kind: 'command', argv: ['true'] }, deliver: null,
  enabled: true, nextRunAt: '2026-12-24T09:00:00.000Z', createdBy: 'user', lastRun: null, waitsForSwitchOn: false, contentDigest: 'v', ...over,
});
const run = (status: string) => ({ id: 'r', scheduledFor: '', status, cause: null, reason: null, missedCount: 0, startedAt: '2026-12-23T09:00:00.000Z', finishedAt: null, exitCode: 1, stdout: null, stderr: null, delivery: null });
const sources = (over: Partial<ListSources> = {}): ListSources => ({ rows: [], own: [], jobs: [], projects: new Map([['p1', 'Harbor']]), agents: new Map([['ada', 'Ada']]), jobAgents: new Map([['cron-1', 'Ada']]), ...over });

describe('one list of automations', () => {
  test('the hub rows and the jobs of Topics are the same kind of row, each once', () => {
    const list = automationList(sources({
      rows: [{ ...blankRow('cron:cron-1', 'jarvis', 'Morning brief'), jobId: 'cron-1', enabled: true }],
      own: [blankRow('app:x', 'mac', 'Backup app')],
      jobs: [job('a', { projectId: 'p1', action: { kind: 'agent', agentId: 'ada' } }), job('cron-1')],
    }));
    expect(list.map((i) => [i.id, i.kind, i.project, i.agent])).toEqual([
      ['cron:cron-1', 'agent', null, 'Ada'], ['app:x', 'app', null, null], ['job:a', 'agent', 'Harbor', 'Ada'],
    ]);
    // Both engines know it: the hub's row keeps its history, the job keeps its commands.
    expect(list[0]!.job?.id).toBe('cron-1');
  });

  test('what waits for you and what is broken is told apart from what is fine or off', () => {
    const list = automationList(sources({ jobs: [
      job('wait', { enabled: false, waitsForSwitchOn: true }), job('bad', { lastRun: run('error') }), job('off', { enabled: false, lastRun: run('error') }), job('ok', { lastRun: run('ok') }), job('live', { lastRun: run('running') }),
    ] }));
    expect(list.map((i) => i.level)).toEqual(['te', 'rotto', 'va', 'va', 'va']);
    expect(list.filter(needsLook).map((i) => i.title)).toEqual(['wait', 'bad']);
    expect(list.filter((i) => matchesItem(i, 'off', '')).map((i) => i.title)).toEqual(['wait', 'off']);
    expect(list.find((i) => i.title === 'live')!.running).toBe(true);
  });

  test('the search reads the name, the project and the agent', () => {
    const list = automationList(sources({ jobs: [job('a', { projectId: 'p1' }), job('b', { action: { kind: 'agent', agentId: 'ada' } })] }));
    expect(list.filter((i) => matchesItem(i, 'all', 'HARB')).map((i) => i.title)).toEqual(['a']);
    expect(list.filter((i) => matchesItem(i, 'all', 'ada')).map((i) => i.title)).toEqual(['b']);
    // A row of the hub is found by who runs it too, as before.
    const [row] = automationList(sources({ rows: [{ ...blankRow('cron:x', 'jarvis', 'Index'), who: 'Muse Spark, then Sonnet' }] }));
    expect(matchesItem(row!, 'all', 'muse spark')).toBe(true);
  });

  test('by project: named projects first, then no project, the one-time jobs and this computer last', () => {
    const list = automationList(sources({
      own: [blankRow('app:x', 'mac', 'App')],
      jobs: [job('loose'), job('once', { schedule: { kind: 'at', at: '2026-12-25T09:00:00.000Z' } }), job('home', { projectId: 'p1' })],
    }));
    expect(groupItems(list, 'project').map((g) => [g.id, g.items.map((i) => i.title)])).toEqual([
      ['name:Harbor', ['home']], ['none', ['loose']], ['once', ['once']], ['computer', ['App']],
    ]);
  });

  test('a group with something to look at comes before the others, whatever its name', () => {
    const list = automationList(sources({ jobs: [job('home', { projectId: 'p1' }), job('fine'), job('wait', { enabled: false, waitsForSwitchOn: true })] }));
    expect(groupItems(list, 'project').map((g) => [g.id, g.items.map((i) => i.title)])).toEqual([['none', ['wait', 'fine']], ['name:Harbor', ['home']]]);
  });

  test('among the ones in order the costliest comes first, and the engine is found by its name', () => {
    const tokens = (n: number) => ({ kind: 'tokens' as const, d1: {}, d7: { claude: n } }) as never;
    const list = automationList(sources({ rows: [{ ...blankRow('a', 'mac', 'Alpha'), usage: tokens(10) }, { ...blankRow('b', 'mac', 'Beta'), usage: tokens(900) }] }));
    expect(groupItems(list, 'project')[0]!.items.map((i) => i.title)).toEqual(['Beta', 'Alpha']);
    expect(list.every((item) => matchesItem(item, 'all', 'launchd', 'Mac launchd'))).toBe(true);
  });

  test('an open row says the error of a job only when it has a Topics job', () => {
    const list = automationList(sources({ rows: [blankRow('cron:x', 'jarvis', 'Index')], jobs: [job('a')] }));
    const id = (title: string) => list.find((item) => item.title === title)!.id;
    expect(saysJobError(list, id('a'))).toBe(true);
    expect(saysJobError(list, id('Index'))).toBe(false);
    expect(saysJobError(list, null)).toBe(false);
  });

  test('what comes next is in time order, only what is on, inside the window', () => {
    const list = automationList(sources({ jobs: [
      job('late', { nextRunAt: '2026-12-23T18:00:00.000Z' }), job('soon', { nextRunAt: '2026-12-23T12:30:00.000Z' }),
      job('off', { enabled: false, nextRunAt: '2026-12-23T13:00:00.000Z' }), job('tomorrow'),
    ] }));
    expect(upNext(list, NOW, Date.parse('2026-12-24T00:00:00.000Z')).map((i) => i.title)).toEqual(['soon', 'late']);
  });
});

describe('AUTO-06: a job two engines know has the state of the one that runs it', () => {
  type Listed = Record<string, unknown> & { id: string };
  const RECORDED_JOBS = RECORDED.cli.jobs as Listed[];
  /** Off in Topics and running in Jarvis; on in Topics and paused in Jarvis; Jarvis alone. */
  const [SITES, EVENING, MORNING] = RECORDED_JOBS.map((j) => j.id) as [string, string, string];
  const copy = (id: string, enabled: boolean, over: Partial<ScheduledJob> = {}) => job(id, { enabled, createdBy: 'importer', nextRunAt: enabled ? '2026-12-23T12:15:00.000Z' : null, ...over });

  /** The answer of the real `/api/cron/jobs` route to what the binary printed. */
  async function listedByRoute(jobs: Listed[]) {
    const router = createCronRouter({
      db: new Database(':memory:'), json: (body: unknown, status = 200) => Response.json(body, { status }), matchRoute: () => null, readJSON: async () => ({}), broadcastToAll: () => {},
    } as never, async () => ({ ok: true, stdout: JSON.stringify({ jobs }) }));
    const url = new URL('http://x/api/cron/jobs');
    return readCronJobs(await (await router(new Request(url), url, url.pathname, 'GET'))!.json());
  }
  /** The recorded jobs as the panel shows them, by id. */
  async function shown(topics: ScheduledJob[], jobs = RECORDED_JOBS) {
    const list = automationList(sources({ rows: withCronJobs([], await listedByRoute(jobs)), jobs: topics }));
    return (id: string) => list.find((i) => i.hub?.jobId === id)!;
  }
  const patched = (over: Record<string, unknown>) => RECORDED_JOBS.map((j) => ({ ...j, ...over }));

  test('off in Topics and running in Jarvis: it is on, and the switch is Jarvis own', async () => {
    const item = (await shown([copy(SITES, false), copy(EVENING, true)]))(SITES);
    expect([item.enabled, item.twice, item.unknown, item.level]).toEqual([true, undefined, undefined, 'va']);
    // The start Jarvis will make, not the empty one of the copy.
    expect(item.next).toBe(Date.parse(RECORDED.route.jobs[0]!.nextRunAt!));
    // No Topics job behind it: nothing here can switch the second engine on.
    expect([item.job, item.hub?.enabled, heldBy(item, true)]).toEqual([null, true, null]);
  });

  test('on in Topics and paused in Jarvis: on, never said to start twice', async () => {
    const item = (await shown([copy(SITES, false), copy(EVENING, true)]))(EVENING);
    expect([item.enabled, item.job?.id, item.twice, item.level, heldBy(item, true)]).toEqual([true, EVENING, undefined, 'va', null]);
  });

  test('known to Jarvis alone: its own state and its last outcome', async () => {
    const item = (await shown([copy(SITES, false), copy(EVENING, true)]))(MORNING);
    expect([item.enabled, item.job, item.next, heldBy(item, true)]).toEqual([false, null, null, null]);
    expect(item.hub?.last).toMatchObject({ outcome: 'error', at: Date.parse(RECORDED.route.jobs[2]!.lastRunAt!) });
  });

  test('on in both: said as broken, so the person switches both off', async () => {
    const item = (await shown([copy(EVENING, true)], patched({ engineEnabled: true })))(EVENING);
    expect([item.enabled, item.twice, item.level]).toEqual([true, true, 'rotto']);
  });

  test('off in both: the switch is the Topics copy, which takes the person signature', async () => {
    const item = (await shown([copy(SITES, false)], patched({ engineEnabled: false })))(SITES);
    expect([item.enabled, item.job?.id, item.next]).toEqual([false, SITES, null]);
  });

  test('a copy that only records leaves the job to Jarvis', async () => {
    const item = (await shown([copy(MORNING, true, { shadow: true })]))(MORNING);
    expect([item.job, item.enabled]).toEqual([null, false]);
  });

  test('an older jarvis-channels, without its own state: nothing is guessed and the commands are held', async () => {
    const older = RECORDED_JOBS.map(({ engineEnabled: _engineEnabled, ...rest }) => rest as Listed);
    const of = await shown([copy(SITES, false), copy(EVENING, true)], older);
    expect([of(SITES).unknown, of(SITES).next, of(SITES).job, heldBy(of(SITES), true)]).toEqual([true, null, null, 'unknown']);
    expect([of(EVENING).twice, heldBy(of(EVENING), true)]).toEqual([undefined, 'unknown']);
    // One Jarvis alone knows has no copy to be mistaken for.
    expect([of(MORNING).unknown, of(MORNING).enabled, heldBy(of(MORNING), true)]).toEqual([undefined, false, null]);
  });

  test('before Jarvis has listed its jobs, the off copy is held and nothing else is', () => {
    expect(waitsForJarvisList(copy(SITES, false), false)).toBe(true);
    expect(waitsForJarvisList(copy(SITES, false), true)).toBe(false);
    // Switching an on copy off starts no second engine; a job born here has no other one.
    expect(waitsForJarvisList(copy(SITES, true), false)).toBe(false);
    expect(waitsForJarvisList(copy(SITES, false, { createdBy: 'user' }), false)).toBe(false);
    expect(waitsForJarvisList(null, false)).toBe(false);
  });

  test('a row only the hub knows says why it is held until the list is there', () => {
    const [item] = automationList(sources({ rows: [{ ...blankRow('cron:x', 'jarvis', 'Index'), jobId: 'x' }] }));
    expect([heldBy(item!, false), heldBy(item!, true)]).toEqual(['unread', 'unknown']);
  });
});

describe('what the person starts names the version on screen', () => {
  test('switching on and running send the digest the list holds', async () => {
    const list = [{ id: 'j1', contentDigest: 'v1' }, { id: 'j2', contentDigest: 'v2' }];
    const seen = shownVersion(list, 'j2');
    const sent: Array<[string, unknown]> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push([String(url).split('/').pop()!, JSON.parse(String(init.body))]);
      return Response.json({});
    }) as unknown as typeof fetch;
    try {
      await scheduledJobsApi.update('j2', { enabled: true }, seen);
      await scheduledJobsApi.runNow('j2', seen);
    } finally { globalThis.fetch = original; }
    expect(sent).toEqual([['j2', { enabled: true, seen: 'v2' }], ['run', { seen: 'v2' }]]);
    expect(shownVersion(null, 'j2')).toBeUndefined();
  });
});

describe('jobAuthor', () => {
  test('words the person, an agent with its short chat id when known, and any stored name', () => {
    expect(['user', 'agent:0123456789ab', 'agent:unidentified', 'importer', 'jarvis-channels'].map(jobAuthor)).toEqual([
      { kind: 'you', name: '' }, { kind: 'agent', name: '01234567' }, { kind: 'agent', name: '' },
      { kind: 'importer', name: '' }, { kind: 'named', name: 'jarvis-channels' },
    ]);
  });
});
