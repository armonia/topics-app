/**
 * OFFLOAD=local bun test client/src/lib/stallReport.test.ts
 *
 * @covers STALL-01
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { resetStallReportForTests, startStallReport } from './stallReport';
import { __queuedPaneAttachTraceForTests, __setPaneAttachTraceSendForTests } from './paneAttachTrace';

const globals = globalThis as unknown as Record<string, unknown>;
const hadWindow = 'window' in globals;
const previousWindow = globals.window;

afterEach(() => {
  resetStallReportForTests();
  __setPaneAttachTraceSendForTests(null);
  if (hadWindow) globals.window = previousWindow;
  else delete globals.window;
});

/** Start the report in a fake desktop shell and hand back a way to tick it. */
function start(shell: 'tauri' | 'web') {
  globals.window = shell === 'tauri' ? { __TAURI_INTERNALS__: {} } : {};
  __setPaneAttachTraceSendForTests(async () => {});
  let handledAt = 0;
  let onTick: ((sentAt: number) => void) | null = null;
  startStallReport((cb) => {
    onTick = cb;
    return () => {};
  }, () => handledAt);
  return {
    started: () => onTick !== null,
    tick(sentAt: number, at = sentAt) {
      handledAt = at;
      onTick?.(sentAt);
    },
    stalls: () => __queuedPaneAttachTraceForTests()
      .filter((e) => e.event === 'js-stall')
      .map((e) => ({ kind: e.fields.kind, ms: e.fields.ms })),
  };
}

describe('startStallReport', () => {
  test('a busy main thread is one `main` line, however many ticks were queued', () => {
    const clock = start('tauri');
    clock.tick(1_000);
    for (let sentAt = 2_000; sentAt <= 21_000; sentAt += 1_000) clock.tick(sentAt, 22_000);
    clock.tick(23_000);
    expect(clock.stalls()).toEqual([{ kind: 'main', ms: 20_000 }]);
  });

  test('a hole between the worker stamps is a `process` stall', () => {
    const clock = start('tauri');
    clock.tick(1_000);
    clock.tick(41_000);
    expect(clock.stalls()).toEqual([{ kind: 'process', ms: 40_000 }]);
  });

  test('a pause shorter than the threshold leaves no line', () => {
    const clock = start('tauri');
    clock.tick(1_000);
    clock.tick(2_000, 11_000);
    expect(clock.stalls()).toEqual([]);
  });

  test('a web client starts no clock', () => {
    expect(start('web').started()).toBe(false);
  });
});
