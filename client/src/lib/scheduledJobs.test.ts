/** @covers SCHED-15, PERSON-SIG-16 */
import { describe, expect, test } from 'bun:test';
import { jobAuthor, listedJobs, scheduledJobsApi, shownVersion } from './scheduledJobs';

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

describe('what the person starts names the version on screen', () => {
  test('switching on, running and converting send the digest the list holds', async () => {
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
      await scheduledJobsApi.convertToCard('j2', 'board', seen);
    } finally { globalThis.fetch = original; }
    expect(sent).toEqual([['j2', { enabled: true, seen: 'v2' }], ['run', { seen: 'v2' }], ['convert-to-card', { projectId: 'board', seen: 'v2' }]]);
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
