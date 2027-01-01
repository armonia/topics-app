/** @covers AGENTS-NOW-01, AGENTS-NOW-02, AGENTS-NOW-03 */
import { describe, expect, test } from 'bun:test';
import type { HealthProblem } from '../../../shared/agents-health';
import { automationFaults, automationRows, closedAutomationRows, hubLook, isOver, needsPerson, setupFaults } from './automationFaults';
import { automationList, type AutomationItem } from './automationList';
import { withHumanNames } from './automationNames';
import { blankRow, type AutomationRow } from './automations';
import type { ScheduledJob } from './scheduledJobs';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-31T03:00:00.000Z');
const runs = (outcomes: string, every = 24 * HOUR): AutomationRow['history'] =>
  [...outcomes].map((c, i) => ({ at: NOW - (i + 1) * every, outcome: c === 'e' ? 'error' : 'ok' }));
/** A hub row as the hub writes it: its last round is the first of its history. */
const row = (key: string, over: Partial<AutomationRow> = {}): AutomationRow => {
  const history = over.history ?? [];
  const last = history[0];
  return { ...blankRow(key, 'jarvis', key), enabled: true, last: { at: last?.at ?? null, outcome: last?.outcome ?? null, exit: null, error: null }, ...over };
};
const items = (rows: AutomationRow[], jobs: ScheduledJob[] = []): AutomationItem[] =>
  automationList({ rows, own: [], jobs, projects: new Map(), agents: new Map(), jobAgents: new Map() });
const job = (id: string, over: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id, name: id, projectId: null, schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' }, action: { kind: 'command', argv: ['true'] }, deliver: null,
  enabled: true, nextRunAt: null, createdBy: 'agent', lastRun: null, waitsForSwitchOn: false, contentDigest: 'v', ...over,
});

describe('what is broken, once per automation', () => {
  test('ten failed rounds are one fault, with how many and since when', () => {
    const list = items([row('watch', { level: 'rotto', history: runs('eeo'), since: NOW - 48 * HOUR }), row('storm', { level: 'rotto', history: runs('eeeeeeeeee', HOUR), since: NOW - 60 * HOUR })]);
    expect(automationFaults(list).map((f) => [f.item.title, f.times, f.atLeast, (NOW - f.since!) / HOUR])).toEqual([['storm', 10, true, 60], ['watch', 2, false, 48]]);
  });

  test('a good round after the failure takes it off, whatever mark the hub still carries', () => {
    const recovered = row('nightly', { level: 'te', history: runs('oeoe'), since: NOW - 8 * 24 * HOUR, reason: 'broken for 8 days' });
    const idle = row('watch', { level: 'te', history: runs('ooo', HOUR), since: NOW - HOUR, reason: 'watch: 6 rounds with nothing to do' });
    expect(automationFaults(items([recovered, idle]))).toEqual([]);
    // Good before it broke, or good with a message that never arrived: still broken.
    const stopped = row('params', { level: 'te', history: runs('oo', 90 * 24 * HOUR), since: NOW - 60 * 24 * HOUR });
    const unsent = row('brief', { level: 'rotto', history: runs('o'), since: NOW - 24 * HOUR, delivered: 'failed' });
    expect(items([stopped, unsent]).map(isOver)).toEqual([false, false]);
    expect(automationFaults(items([stopped, unsent]))).toHaveLength(2);
  });

  test('what the hub marks as yours but is only broken is a fault; a switch, an ok and a vote are yours', () => {
    const neglected = row('router', { level: 'te', history: runs('eo'), since: NOW - HOUR, reason: 'router: 1132 errors in 1795 rounds' });
    const gate = row('release', { level: 'te', gate: true, since: NOW - HOUR });
    const vote = row('recap', { level: 'te', since: null });
    const list = items([neglected, gate, vote], [job('new', { enabled: false, waitsForSwitchOn: true })]);
    expect(list.filter(needsPerson).map((i) => i.title)).toEqual(['release', 'recap', 'new']);
    // The name is on the row already: the reason does not say it again.
    expect(automationFaults(list).map((f) => [f.item.title, f.said])).toEqual([['router', '1132 errors in 1795 rounds']]);
  });

  test('a job of Topics that failed says its own reason', () => {
    const run = { id: 'r', scheduledFor: '', status: 'error', cause: null, reason: 'Exit code 2.', missedCount: 0, startedAt: '2026-12-31T02:00:00.000Z', finishedAt: null, exitCode: 2, stdout: null, stderr: null, delivery: null };
    expect(automationFaults(items([], [job('sync', { lastRun: run })]))).toMatchObject([{ times: 1, said: 'Exit code 2.', since: NOW - HOUR }]);
  });
});

describe('how many rows the automations take, with the page open and closed', () => {
  const bad = { id: 'r', scheduledFor: '', status: 'error', cause: null, reason: null, missedCount: 0, startedAt: '2026-12-31T02:00:00.000Z', finishedAt: null, exitCode: 2, stdout: null, stderr: null, delivery: null };
  const at = (hours: number) => ({ kind: 'at' as const, at: new Date(NOW + hours * HOUR).toISOString() });
  const toSwitchOn = (n: number) => Array.from({ length: n }, (_, i) => job(`new-${i}`, { enabled: false, waitsForSwitchOn: true }));

  test('a decision, a fault and one due today are a row each; twenty-two others to switch on are one', () => {
    const rows = [row('recap', { level: 'te', since: null }), row('check', { level: 'rotto', history: runs('e'), since: NOW - HOUR }), row('fine', { history: runs('o') })];
    const today = [job('t1', { enabled: false, waitsForSwitchOn: true, schedule: at(2) }), job('t2', { enabled: false, waitsForSwitchOn: true, schedule: at(23) })];
    expect(closedAutomationRows(rows, [...toSwitchOn(22), ...today], NOW)).toBe(5);
    expect(closedAutomationRows([], toSwitchOn(1), NOW)).toBe(1);
    expect(automationRows([], NOW)).toBe(0);
  });

  test('a job that failed and was then switched off is not broken, though the bell still lists it', () => {
    expect(closedAutomationRows([], [job('off', { enabled: false, lastRun: bad }), job('on', { lastRun: bad })], NOW)).toBe(1);
  });

  test('one automation both engines list is one row, by the word of who runs it', () => {
    const shared = row('cron:both', { jobId: 'both', level: 'rotto', history: runs('e'), since: NOW - HOUR });
    expect(closedAutomationRows([shared], [job('both', { lastRun: bad })], NOW)).toBe(1);
    expect(closedAutomationRows([{ ...shared, level: 'va' }], [job('both', { lastRun: bad })], NOW)).toBe(0);
  });

  test('of the hub only what the count needs is kept, with its silent sources', () => {
    const card = { key: 'cron:a', provider: 'jarvis', title: 'a', level: 'rotto', since: NOW, last: { at: NOW, outcome: 'error' }, tech: { prompt: 'a long text' } };
    const sources = [{ name: 'github', label: 'GitHub', ok: false, at: null, pending: false, note: '?' }, { name: 'mac', label: 'Mac', ok: true, at: NOW, pending: false, note: null }];
    const look = hubLook({ cards: { 'cron:a': card }, broken: [card], footer: { sources } });
    expect([look.silent, look.rows.length, look.rows[0]!.tech.prompt, closedAutomationRows(look.rows, [], NOW)]).toEqual([1, 1, null, 1]);
  });
});

describe('the setup of the agents', () => {
  const problem = (type: string, ref: string, severity: HealthProblem['severity'] = 'error'): HealthProblem => ({ id: `${type}:${ref}`, type, severity, sentence: ref, destination: { section: 'jobs', ref } });
  test('one row per kind, a notice is only counted', () => {
    const found = setupFaults([
      problem('job-without-agent', 'engine:a'), problem('job-without-agent', 'engine:b'), problem('tool-down', 't'),
      problem('chat-unnamed', '1', 'warning'), problem('chat-unnamed', '2', 'warning'),
    ]);
    expect(found.broken.map((b) => [b.problem.destination.ref, b.more])).toEqual([['engine:a', 1], ['t', 0]]);
    expect(found.notices).toBe(2);
  });
});

describe('names', () => {
  const named = (r: AutomationRow) => withHumanNames(items([r]), (item) => `Automation on ${item.system}`)[0]!.title;
  test('a label of the system is never the name', () => {
    expect(named(row('com.acme.disk-check', { what: 'Checks the free space. Every night.' }))).toBe('Checks the free space');
    expect(named(row('com.acme.disk-check'))).toBe('Automation on jarvis');
    expect(named(row('disk-budget-check'))).toBe('Automation on jarvis');
    expect(named(row('cron-when: checks what the chats wait for'))).toBe('Checks what the chats wait for');
    expect(named(row('Acme: the full check'))).toBe('Acme: the full check');
    expect(named(row('Backup'))).toBe('Backup');
    expect(named(row('Follow-up of the week'))).toBe('Follow-up of the week');
    expect(named(row('com.acme.x', { what: 'word '.repeat(40) })).length).toBeLessThanOrEqual(81);
  });
});
