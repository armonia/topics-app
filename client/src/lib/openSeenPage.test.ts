/**
 * @covers BROWSER-HISTORY-01
 */
import { beforeEach, expect, test } from 'bun:test';
import { __resetSiteHistory, recordSiteVisit } from '../state/browserSiteHistory';
import { openSeenPage } from './openSeenPage';

const PAGE = { url: 'https://a.test/report', agent: 'chat-1' };

async function open(page: { url: string; agent?: string }, found: 'window' | 'none') {
  const did: string[] = [];
  await openSeenPage(page, { here: (url) => did.push(`here ${url}`), there: () => did.push('there') }, async () => {
    did.push('asked');
    return found;
  });
  return did;
}

beforeEach(() => {
  __resetSiteHistory();
  recordSiteVisit(PAGE.url, 1_000, PAGE.agent);
});

test('a page the agent still shows is gone to', async () => {
  expect(await open(PAGE, 'window')).toEqual(['asked', 'there']);
});

test('one it closed opens here', async () => {
  expect(await open(PAGE, 'none')).toEqual(['asked', `here ${PAGE.url}`]);
});

test('one it has moved on from opens here, and so does a page of the person', async () => {
  recordSiteVisit('https://a.test/next', 2_000, PAGE.agent);
  expect(await open(PAGE, 'window')).toEqual([`here ${PAGE.url}`]);
  expect(await open({ url: 'https://b.test/' }, 'window')).toEqual(['here https://b.test/']);
});
