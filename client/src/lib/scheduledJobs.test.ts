/** @covers SCHED-15 */
import { describe, expect, test } from 'bun:test';
import { listedJobs } from './scheduledJobs';

const job = (name: string, waitsForSwitchOn = false) => ({ name, waitsForSwitchOn });
const names = (list: Array<{ name: string }>) => list.map((j) => j.name);

describe('listedJobs', () => {
  const jobs = [job('Nightly copy'), job('Weekly report'), job('Tenders and registers', true), job('Mail digest'), job('Tender alerts', true)];

  test('puts the waiting jobs first and keeps the order within each part', () => {
    expect(names(listedJobs(jobs, ''))).toEqual(['Tenders and registers', 'Tender alerts', 'Nightly copy', 'Weekly report', 'Mail digest']);
    expect(names(jobs)[0]).toBe('Nightly copy');
  });

  test('searches by name, whatever the case and the spaces around', () => {
    expect(names(listedJobs(jobs, '  REPORT '))).toEqual(['Weekly report']);
    expect(names(listedJobs(jobs, 'tender'))).toEqual(['Tenders and registers', 'Tender alerts']);
    expect(listedJobs(jobs, 'nothing')).toEqual([]);
  });
});
