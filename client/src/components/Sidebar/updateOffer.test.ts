/** @covers SETPAGE-10 */
import { describe, expect, test } from 'bun:test';
import { updateOffer } from './updateOffer';

const base = { available: true, swUpdate: false, autoUpdate: false } as const;

describe('updateOffer', () => {
  test('a release offers one gesture, and none when it installs itself', () => {
    const status = { state: 'update-available', version: '9.9.9' } as const;
    expect(updateOffer({ ...base, status }).action?.run).toBe('download');
    expect(updateOffer({ ...base, status, autoUpdate: true })).toMatchObject({ kind: 'auto', action: null });
  });

  test('a downloaded release is installed, a failed check is retried', () => {
    expect(updateOffer({ ...base, status: { state: 'ready' } }).action?.run).toBe('install');
    expect(updateOffer({ ...base, status: { state: 'error', error: 'fetch failed' } }).action).toEqual({ run: 'check', labelKey: 'common.retry' });
  });

  test('without a shell only a waiting service worker has something to do', () => {
    expect(updateOffer({ ...base, available: false, status: { state: 'idle' } }).action).toBeNull();
    expect(updateOffer({ ...base, available: false, swUpdate: true, status: { state: 'idle' } }).action?.run).toBe('reload');
  });
});
