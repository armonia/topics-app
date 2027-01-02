/**
 * @covers RUNTIME-23
 * @covers IDLE-09
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { isDocumentVisible, startVisibleInterval, type VisibleIntervalEnv } from './documentVisibility';

function createEnv(visible: boolean) {
  const listeners = new Set<() => void>();
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const env: VisibleIntervalEnv = {
    isVisible: () => visible,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setInterval(callback) {
      const id = nextId++;
      timers.set(id, callback);
      return id;
    },
    clearInterval(timer) { timers.delete(timer as number); },
  };
  return {
    env,
    timers,
    setVisible(next: boolean) {
      visible = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

describe('startVisibleInterval', () => {
  test('stops its timer while hidden and refreshes once on return', () => {
    const env = createEnv(true);
    let calls = 0;
    const stop = startVisibleInterval(() => { calls += 1; }, 1000, env.env);

    expect(env.timers.size).toBe(1);
    env.setVisible(false);
    expect(env.timers.size).toBe(0);
    env.setVisible(true);
    expect(env.timers.size).toBe(1);
    expect(calls).toBe(1);
    stop();
    expect(env.timers.size).toBe(0);
  });

  test('does not arm while hidden and disposal prevents a later restart', () => {
    const env = createEnv(false);
    let calls = 0;
    const stop = startVisibleInterval(() => { calls += 1; }, 1000, env.env);

    expect(env.timers.size).toBe(0);
    stop();
    env.setVisible(true);
    expect(env.timers.size).toBe(0);
    expect(calls).toBe(0);
  });
});

describe('a window the shell says nobody can see (IDLE-09)', () => {
  const g = globalThis as { document?: unknown; window?: unknown; __topicsWindowUnseen?: boolean };
  const real = { document: g.document, window: g.window };
  afterEach(() => {
    for (const key of ['document', 'window'] as const) {
      if (real[key] === undefined) delete g[key]; else g[key] = real[key];
    }
    delete g.__topicsWindowUnseen;
  });

  test('periodic reads stop while it is covered and read once on return, the live channel goes on', async () => {
    g.document = Object.assign(new EventTarget(), { hidden: false });
    const shell = new EventTarget();
    g.window = shell;
    const tell = (unseen: boolean) => {
      g.__topicsWindowUnseen = unseen;
      shell.dispatchEvent(new Event('topics:window-unseen'));
    };
    let reads = 0;
    const stop = startVisibleInterval(() => { reads += 1; }, 5);
    try {
      tell(true);
      await Bun.sleep(40);
      expect(reads).toBe(0);
      // What writes the live frames in asks this, and WebKit keeps the page running.
      expect(isDocumentVisible()).toBe(true);
      tell(false);
      expect(reads).toBe(1);
    } finally {
      stop();
    }
  });
});
