/**
 * @covers HUBBR-04
 *
 * The hub's project icons across a hub that goes down and comes back: no
 * request while it is down, and the icon on both kinds of row without a
 * reload. The components are rendered to a string (no DOM in this project):
 * the store under them is driven as the socket and the fetch would.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { ProjectMark } from '../components/Automations/AutomationMarks';
import { JobProjectIcon } from '../components/Sidebar/JobProjectIcon';
import { readJson } from '../lib/readJson';
import { subscribeHubIcon } from './hubIcons';
import { _adoptForTests, _resetForTests, _setSnapshotFetchForTests } from './hubLive';

const realFetch = globalThis.fetch;
let asked: string[] = [];
let answer: () => Response;
const icon = () => new Response(new Blob(['png'], { type: 'image/png' }), { headers: { 'content-type': 'image/png' } });
const settle = () => new Promise((r) => setTimeout(r, 5));

const down = (at: number) => _adoptForTests({ type: 'hub:live', topic: 'pace', error: 'hub down', down: true, at });
const up = (at: number) => _adoptForTests({ type: 'hub:live', topic: 'pace', data: [], at });

beforeEach(() => {
  asked = [];
  answer = icon;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return answer();
  }) as typeof fetch;
  _setSnapshotFetchForTests(async () => new Response('{}', { status: 503 }));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  _resetForTests();
  _setSnapshotFetchForTests(null);
});

describe('HUBBR-04: the hub\'s icons come back with the hub', () => {
  it('down: nothing asked and nothing drawn; back: both rows draw the icon, read once', async () => {
    const path = '/api/hub/project-icon?name=acme-docs';
    const job = () => renderToStaticMarkup(<JobProjectIcon hubIcon={path} />);
    const mark = () => renderToStaticMarkup(<ProjectMark project={{ name: 'acme-docs', icon: '/api/project-icon?name=acme-docs' }} />);
    down(1);
    const offJob = subscribeHubIcon(path, () => {});
    const offMark = subscribeHubIcon(path, () => {});
    await settle();
    expect(asked).toEqual([]);
    expect(job()).toBe('');
    // An <img> with the bridge's address is itself a request to a hub that is down.
    expect(mark()).toBe('');

    up(2);
    await settle();
    expect(asked).toEqual([path]);
    expect(job()).toContain('src="blob:');
    expect(mark()).toContain('src="blob:');
    offJob();
    offMark();
  });

  it('a 502 before anybody knew the hub was down is not kept as «no icon»', async () => {
    const path = '/api/hub/project-icon?name=acme-api';
    answer = () => new Response('{}', { status: 502 });
    const off = subscribeHubIcon(path, () => {});
    await settle();
    answer = icon;
    down(1);
    up(2);
    await settle();
    expect(asked).toHaveLength(2);
    expect(renderToStaticMarkup(<JobProjectIcon hubIcon={path} />)).toContain('src="blob:');
    off();
  });

  it('a project with no icon is asked once', async () => {
    const path = '/api/hub/project-icon?name=plain';
    answer = () => new Response('{}', { status: 404 });
    subscribeHubIcon(path, () => {})();
    await settle();
    subscribeHubIcon(path, () => {})();
    await settle();
    expect(asked).toHaveLength(1);
  });

  it('the usage is answered by the proxy: read with the hub down, while the routes of the hub are not asked', async () => {
    answer = () => new Response('{}');
    down(1);
    expect(await readJson('/api/hub-usage?days=1')).toEqual({});
    expect(await readJson('/api/hub/live')).toBeNull();
    expect(asked).toEqual(['/api/hub-usage?days=1']);
  });
});
