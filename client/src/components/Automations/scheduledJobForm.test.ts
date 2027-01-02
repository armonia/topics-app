/**
 * The scheduled job form as data: schedule, request and preview.
 *
 * @covers SCHED-09
 */
import { describe, expect, test } from 'bun:test';
import { previewOccurrences, splitCommand } from '../../lib/scheduledJobs';
import { draftOf, emptyDraft, inputOf, scheduleOf } from './scheduledJobForm';

describe('the scheduled job form', () => {
  test('a daily draft writes a cron rule at the chosen time', () => {
    const draft = { ...emptyDraft(), whenKind: 'daily' as const, time: '18:30', timeZone: 'Europe/Rome' };
    expect(scheduleOf(draft)).toEqual({ kind: 'cron', expr: '30 18 * * *', tz: 'Europe/Rome' });
  });

  test('a command line keeps a quoted stretch as one word', () => {
    expect(splitCommand(`echo "a b" 'c d' e`)).toEqual(['echo', 'a b', 'c d', 'e']);
  });

  test('a job read back into the form writes the same request', () => {
    const input = inputOf({ ...emptyDraft(), kind: 'command', name: ' Saluto ', commandLine: 'echo "a b"', cwd: '/tmp', whenKind: 'every', everyMinutes: '10', deliver: 'owner' });
    const job = { id: 'j', createdBy: 'user', enabled: true, nextRunAt: null, lastRun: null, waitsForSwitchOn: false, contentDigest: 'v', ...input };
    expect(inputOf(draftOf(job))).toEqual(input);
    expect(input.name).toBe('Saluto');
  });

  test('a workflow read back keeps its steps, their ok and what the form does not show', () => {
    const steps = [
      { title: 'Notes', ask: false, action: { kind: 'agent' as const, prompt: 'write', chatMode: 'fresh' as const, model: 'm' } },
      { title: 'Publish', ask: true, action: { kind: 'command' as const, argv: ['sh', 'publish'], cwd: '/srv', timeoutSec: 90 } },
    ];
    const job = { id: 'j', name: 'Release', projectId: null, createdBy: 'user', enabled: true, nextRunAt: null, lastRun: null, waitsForSwitchOn: false, contentDigest: 'v', deliver: null, schedule: { kind: 'every' as const, minutes: 60 }, action: { kind: 'workflow' as const, steps } };
    expect(inputOf(draftOf(job)).action).toEqual({ kind: 'workflow', steps });
  });

  test('the preview lists three occurrences and refuses a rule the server would refuse', () => {
    const now = new Date('2030-03-04T08:00:00Z');
    const ok = previewOccurrences({ kind: 'cron', expr: '30 18 * * *', tz: 'UTC' }, now, true);
    expect(ok.ok && ok.at.map((d) => d.toISOString())).toEqual(['2030-03-04T18:30:00.000Z', '2030-03-05T18:30:00.000Z', '2030-03-06T18:30:00.000Z']);
    expect(previewOccurrences({ kind: 'cron', expr: '61 * * * *', tz: 'UTC' }, now, true).ok).toBe(false);
    expect(previewOccurrences({ kind: 'at', at: '2020-01-01T00:00:00Z' }, now, true).ok).toBe(false);
  });
});
