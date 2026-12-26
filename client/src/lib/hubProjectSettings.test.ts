/**
 * The app writes the hub's project settings as the person's: they hold the
 * weekly caps.
 *
 * @covers HUBBR-16
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { writeHubProjectSettings } from './hubProjectSettings';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function serve(res: Response): RequestInit[] {
  const sent: RequestInit[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => { sent.push(init!); return res; }) as typeof fetch;
  return sent;
}

describe('writeHubProjectSettings', () => {
  test('carries the interface mark and the body as given', async () => {
    const sent = serve(new Response('{"ok":true}'));
    expect(await writeHubProjectSettings('{"name":"a","budgetPct":20}')).toEqual({ ok: true });
    expect(new Headers(sent[0]!.headers).get('X-Topics-Action-Origin')).toBe('interface');
    expect(sent[0]!.body).toBe('{"name":"a","budgetPct":20}');
  });

  test('a person_only refusal is told apart from the hub refusing', async () => {
    serve(new Response('{"code":"person_only","error":"nope"}', { status: 403 }));
    expect(await writeHubProjectSettings('{}')).toEqual({ ok: false, personOnly: true, why: 'nope' });
    serve(new Response('{"error":"disk full"}', { status: 500 }));
    expect(await writeHubProjectSettings('{}')).toEqual({ ok: false, personOnly: false, why: 'disk full' });
    serve(new Response('not json', { status: 502 }));
    expect(await writeHubProjectSettings('{}')).toEqual({ ok: false, personOnly: false, why: 'HTTP 502' });
  });
});
