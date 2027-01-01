import { afterEach, describe, expect, test } from 'bun:test';
import { answerNoticeTest } from './apiNoticeAnswer';
import { noticesApi } from './apiNotices';

/**
 * What the server reads to know the person, and what lets the app ask for a signature.
 * @covers NOTIF-ROUTE-02
 */
describe('noticesApi', () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });
  function record() {
    const seen: { url: string; init: RequestInit & { personGesture?: boolean } }[] = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    return seen;
  }

  test('a choice carries the interface mark and is a gesture of the person', async () => {
    const seen = record();
    await noticesApi.choose('finished', { mac: false });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toEndWith('/api/notifications/preferences/finished');
    expect([seen[0].init.method, seen[0].init.body, seen[0].init.personGesture]).toEqual(['PUT', '{"mac":false}', true]);
    expect(new Headers(seen[0].init.headers).get('X-Topics-Action-Origin')).toBe('interface');
  });

  test('a file of the person is one write, with the mark and as a gesture', async () => {
    const seen = record();
    await noticesApi.keepOwnSound('look', 'Bell', new Uint8Array([82, 73, 255]));
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toEndWith('/api/notifications/own-sound');
    expect([seen[0].init.method, seen[0].init.body, seen[0].init.personGesture]).toEqual(['PUT', '{"type":"look","name":"Bell","wav":"Ukn/"}', true]);
    expect(new Headers(seen[0].init.headers).get('X-Topics-Action-Origin')).toBe('interface');
  });

  test('one change to several types is one write, with the mark and as a gesture', async () => {
    const seen = record();
    await noticesApi.chooseMany(['look', 'finished'], { sound: { volume: 30 } });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toEndWith('/api/notifications/preferences');
    expect([seen[0].init.method, seen[0].init.body, seen[0].init.personGesture]).toEqual(['PUT', '{"types":["look","finished"],"patch":{"sound":{"volume":30}}}', true]);
  });

  test('a test notice carries the mark and never asks for a signature', async () => {
    const seen = record();
    await noticesApi.sendTest('decide', 'phone');
    expect(seen[0].init.body).toBe('{"type":"decide","channel":"phone"}');
    expect(new Headers(seen[0].init.headers).get('X-Topics-Action-Origin')).toBe('interface');
    expect(seen[0].init.personGesture).toBeUndefined();
  });

  test('the answer to a test goes back as the window, without a signature', async () => {
    const seen = record();
    await answerNoticeTest('t1', { banner: 'delivered', sound: 'off' });
    expect(seen[0].url).toEndWith('/api/notifications/test/t1/answer');
    expect([seen[0].init.method, seen[0].init.body]).toEqual(['POST', '{"banner":"delivered","sound":"off"}']);
    expect(new Headers(seen[0].init.headers).get('X-Topics-Action-Origin')).toBe('interface');
    expect(new Headers(seen[0].init.headers).get('Content-Type')).toBe('application/json');
    expect(seen[0].init.personGesture).toBeUndefined();
  });
});
