/**
 * @covers UPDATER-04
 */
import { describe, expect, test } from 'bun:test';
import { ACTIVITY_REPORT_MS, startActivityReports } from './updaterActivity';

describe('startActivityReports', () => {
  test('throttles bursts of input to one report per window', () => {
    const handlers = new Map<string, EventListener>();
    const fakeWindow = {
      addEventListener: (n: string, h: EventListener) => { handlers.set(n, h); },
      removeEventListener: (n: string) => { handlers.delete(n); },
    };
    (globalThis as { window?: unknown }).window = fakeWindow;
    let t = 1_000_000;
    let reports = 0;
    const stop = startActivityReports(() => { reports++; }, () => t);
    const fire = handlers.get('keydown')!;
    fire(new Event('keydown'));
    fire(new Event('keydown'));
    expect(reports).toBe(1);
    t += ACTIVITY_REPORT_MS;
    fire(new Event('keydown'));
    expect(reports).toBe(2);
    stop();
    expect(handlers.size).toBe(0);
    delete (globalThis as { window?: unknown }).window;
  });
});
