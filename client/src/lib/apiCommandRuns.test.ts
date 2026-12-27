import { describe, expect, test } from 'bun:test';
import { commandRunsApi } from './apiCommandRuns';

// @covers CHAT-RUN-06
// On a Mac the Run itself is refused without the person's signature: the app has to ask for it.
describe('commandRunsApi.start', () => {
  test('sends the interface mark and asks for the signature when refused', async () => {
    let seen: (RequestInit & { personGesture?: true }) | undefined;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ runId: 'r' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try {
      await commandRunsApi.start('s', { messageId: 'm', blockKey: 0, command: 'sudo id' });
    } finally {
      globalThis.fetch = real;
    }
    expect(new Headers(seen?.headers).get('X-Topics-Action-Origin')).toBe('interface');
    expect(seen?.personGesture).toBe(true);
  });
});

// Away from the computer the person confirms with a passkey of this device:
// the Run says whether this app can, and the answer travels with the run key.
describe('confirming with the passkey of this device', () => {
  const capture = async (work: () => Promise<unknown>) => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response(JSON.stringify({ runId: 'r' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    try { await work(); } finally { globalThis.fetch = real; }
    return seen;
  };
  const start = () => commandRunsApi.start('s', { messageId: 'm', blockKey: 0, command: 'sudo id' });

  test('Run says it can sign only where a passkey can be asked', async () => {
    const [plain] = await capture(start);
    expect(new Headers(plain.init?.headers).get('X-Topics-Run-Confirm')).toBeNull();
    const g = globalThis as unknown as { PublicKeyCredential?: unknown };
    const before = Object.getOwnPropertyDescriptor(navigator, 'credentials');
    g.PublicKeyCredential = class {};
    Object.defineProperty(navigator, 'credentials', { value: {}, configurable: true });
    try {
      const [able] = await capture(start);
      expect(new Headers(able.init?.headers).get('X-Topics-Run-Confirm')).toBe('passkey');
    } finally {
      delete g.PublicKeyCredential;
      if (before) Object.defineProperty(navigator, 'credentials', before);
      else delete (navigator as unknown as { credentials?: unknown }).credentials;
    }
  });

  test('the confirmation goes to its run, from the window that pressed Run', async () => {
    const [sent] = await capture(() => commandRunsApi.confirm('s', 'r1', { nonce: 'n', cancel: true }));
    expect(sent.url).toContain('/sessions/s/command-runs/r1/confirm');
    const headers = new Headers(sent.init?.headers);
    expect(headers.get('X-Topics-Action-Origin')).toBe('interface');
    expect(headers.get('X-Topics-Run-Key')).toMatch(/^[0-9a-f]{48}$/);
    expect(JSON.parse(String(sent.init?.body))).toEqual({ nonce: 'n', cancel: true });
  });
});
