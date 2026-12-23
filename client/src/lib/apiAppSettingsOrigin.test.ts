/**
 * Settings writes from the interface carry the interface origin.
 *
 * Loosening an agent guard (Claude Code mode, Codex approval mode) is the
 * person's: the server takes it only from the interface. Without the header
 * the person's own change from Settings would be refused with 403.
 *
 * @covers PERSON-SIG-09
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { appSettingsApi } from './apiSystem';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

describe('appSettingsApi.update · interface origin', () => {
  test('PUT /app-settings sends X-Topics-Action-Origin: interface', async () => {
    let seen: RequestInit | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ ok: true, settings: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    await appSettingsApi.update({ codexApprovalMode: 'full-access' } as never);
    expect(seen?.method).toBe('PUT');
    expect(new Headers(seen?.headers).get('X-Topics-Action-Origin')).toBe('interface');
  });
});
