/**
 * @covers SCHED-09
 */
import { describe, expect, test } from 'bun:test';
import { isEditable } from './scheduledJobForm';
import type { ScheduledJob } from '../../lib/scheduledJobs';

const jobWith = (action: unknown) => ({ id: 'j', action }) as unknown as ScheduledJob;

describe('which jobs the form can edit', () => {
  test('every kind can be edited; a recurring card only on a cron, a trial of another scheduler never', () => {
    for (const kind of ['command', 'agent', 'workflow']) expect(isEditable(jobWith({ kind }))).toBe(true);
    const card = { id: 'j', projectId: 'p', action: { kind: 'card', text: 'x' }, schedule: { kind: 'cron' } } as unknown as ScheduledJob;
    expect(isEditable(card)).toBe(true);
    expect(isEditable({ ...card, schedule: { kind: 'every', minutes: 5 } })).toBe(false);
    expect(isEditable({ ...card, shadow: true })).toBe(false);
  });
});
