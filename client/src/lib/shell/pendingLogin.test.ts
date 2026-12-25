/**
 * A login typed halfway holds its hidden browser pane against the cap
 * (card 7a61541d): what the page check sees, and when the hold starts and ends.
 *
 * @covers LEAK-01
 */
import { describe, expect, test } from 'bun:test';
import {
  LOGIN_HOLD_MAX_MS,
  PENDING_LOGIN_JS,
  createPendingLoginWatch,
  parsePendingLogin,
  TYPED_TEXT_JS,
} from './pendingLogin';

// ── The in-page check, run against a minimal fake document ─────────────────

interface FakeInput {
  tagName: 'INPUT';
  type: string;
  value: string;
  autocomplete?: string;
  form?: { elements: FakeInput[] } | null;
}

function input(type: string, value = '', autocomplete = ''): FakeInput {
  return { tagName: 'INPUT', type, value, autocomplete, form: null };
}

function form(...els: FakeInput[]): FakeInput[] {
  const f = { elements: els };
  for (const e of els) e.form = f;
  return els;
}

/** Only the selectors PENDING_LOGIN_JS uses, matched by hand. */
function fakeDocument(inputs: FakeInput[]) {
  const matches = (e: FakeInput, sel: string): boolean => {
    const s = sel.trim();
    if (s === 'input[type="password"]') return e.type === 'password';
    if (s === 'input[type="email"]') return e.type === 'email';
    const ac = /^input\[autocomplete~="([^"]+)"\]$/.exec(s);
    if (ac) return (e.autocomplete ?? '').split(/\s+/).includes(ac[1]!);
    throw new Error(`unexpected selector ${s}`);
  };
  return {
    querySelectorAll: (sel: string) => inputs.filter((e) => sel.split(',').some((part) => matches(e, part))),
  };
}

function runInPage(doc: unknown): string {
  return new Function('document', `return ${PENDING_LOGIN_JS};`)(doc) as string;
}

describe('TYPED_TEXT_JS', () => {
  const ask = (...fields: object[]) =>
    new Function('document', `return ${TYPED_TEXT_JS};`)({ querySelectorAll: () => fields }) as string;

  test('text in any editable field counts, login or not', () => {
    expect(ask(input('text', 'a note'))).toBe('1');
    expect(ask({ type: 'textarea', value: 'a long answer' })).toBe('1');
    expect(ask({ isContentEditable: true, textContent: 'a draft' })).toBe('1');
    expect(ask(input('text'), input('password', 'hunter2'))).toBe('1');
  });

  test('empty fields and values nobody types do not', () => {
    expect(ask(input('text'), input('hidden', 'token'), input('submit', 'Send'), input('checkbox', 'on'))).toBe('0');
    expect(ask({ type: 'text', value: 'fixed', readOnly: true }, { type: 'text', value: 'off', disabled: true })).toBe('0');
    expect(ask({ isContentEditable: true, textContent: ' ' }, { isContentEditable: false, textContent: 'label' })).toBe('0');
  });
});

describe('PENDING_LOGIN_JS', () => {
  test('a typed password is a login in progress', () => {
    expect(runInPage(fakeDocument(form(input('text', ''), input('password', 'hunter2'))))).toBe('1');
  });

  test('a username typed next to an empty password is a login in progress', () => {
    expect(runInPage(fakeDocument(form(input('text', 'ada'), input('password', ''))))).toBe('1');
  });

  test('the email step of a two-step login, and a one-time code, count', () => {
    expect(runInPage(fakeDocument([input('email', 'ada@example.com')]))).toBe('1');
    expect(runInPage(fakeDocument([input('text', 'ada', 'username')]))).toBe('1');
    expect(runInPage(fakeDocument([input('text', '12', 'one-time-code')]))).toBe('1');
  });

  test('an empty login form, or text typed outside any login form, does not', () => {
    expect(runInPage(fakeDocument(form(input('text', ''), input('password', ''))))).toBe('0');
    expect(runInPage(fakeDocument([input('text', 'a search query')]))).toBe('0');
    expect(runInPage(fakeDocument([]))).toBe('0');
  });

  test('a page that throws answers empty, which reads as no', () => {
    const doc = { querySelectorAll: () => { throw new Error('boom'); } };
    expect(runInPage(doc)).toBe('');
    expect(parsePendingLogin('')).toBe(false);
  });

  test('only an explicit 1 holds', () => {
    expect(parsePendingLogin('1')).toBe(true);
    for (const raw of ['0', '', 'true', 1, null, undefined]) expect(parsePendingLogin(raw)).toBe(false);
  });
});

// ── The watch: when to ask, when to hold, when to let go ───────────────────

function harness(answer: () => Promise<string>) {
  let t = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const changes: boolean[] = [];
  let asked = 0;
  const watch = createPendingLoginWatch({
    evaluate: (js) => {
      expect(js).toBe(PENDING_LOGIN_JS);
      asked += 1;
      return answer();
    },
    onChange: (held) => changes.push(held),
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: t + ms, fn });
      return id;
    },
    clearTimeout: (h) => { timers.delete(h as number); },
  });
  return {
    watch,
    changes,
    asked: () => asked,
    pending: () => timers.size,
    advance(ms: number) {
      t += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= t) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('createPendingLoginWatch', () => {
  test('hidden with a login typed: held; visible again: released', async () => {
    const h = harness(async () => '1');
    h.watch.update(true, true);
    h.watch.update(true, false);
    await flush();
    expect(h.changes).toEqual([true]);
    h.watch.update(true, true);
    expect(h.changes).toEqual([true, false]);
    expect(h.pending()).toBe(0);
  });

  test('hidden with nothing typed: no hold', async () => {
    const h = harness(async () => '0');
    h.watch.update(true, true);
    h.watch.update(true, false);
    await flush();
    expect(h.changes).toEqual([]);
  });

  test('asked once per hide, not on every render while hidden', async () => {
    const h = harness(async () => '0');
    h.watch.update(true, true);
    h.watch.update(true, false);
    h.watch.update(true, false);
    h.watch.update(true, false);
    await flush();
    expect(h.asked()).toBe(1);
    h.watch.update(true, true);
    h.watch.update(true, false);
    expect(h.asked()).toBe(2);
  });

  test('a pane never shown, or not ready, is not asked', async () => {
    const h = harness(async () => '1');
    h.watch.update(true, false);
    h.watch.update(false, true);
    h.watch.update(false, false);
    await flush();
    expect(h.asked()).toBe(0);
    expect(h.changes).toEqual([]);
  });

  test('the hold is bounded: it ends after LOGIN_HOLD_MAX_MS', async () => {
    const h = harness(async () => '1');
    h.watch.update(true, true);
    h.watch.update(true, false);
    await flush();
    h.advance(LOGIN_HOLD_MAX_MS - 1);
    expect(h.changes).toEqual([true]);
    h.advance(1);
    expect(h.changes).toEqual([true, false]);
  });

  test('an answer that arrives after the pane is visible again is dropped', async () => {
    let resolve!: (v: string) => void;
    const h = harness(() => new Promise<string>((r) => { resolve = r; }));
    h.watch.update(true, true);
    h.watch.update(true, false);
    h.watch.update(true, true);
    resolve('1');
    await flush();
    expect(h.changes).toEqual([]);
    expect(h.pending()).toBe(0);
  });

  test('a page that cannot answer holds nothing', async () => {
    const h = harness(() => Promise.reject(new Error('no such browser pane')));
    h.watch.update(true, true);
    h.watch.update(true, false);
    await flush();
    expect(h.changes).toEqual([]);
  });

  test('after dispose nothing changes and no timer is left', async () => {
    const h = harness(async () => '1');
    h.watch.update(true, true);
    h.watch.update(true, false);
    h.watch.dispose();
    await flush();
    expect(h.changes).toEqual([]);
    expect(h.pending()).toBe(0);
  });

  test('dispose while held clears the bound timer: nothing fires after the unmount', async () => {
    const h = harness(async () => '1');
    h.watch.update(true, true);
    h.watch.update(true, false);
    await flush();
    expect(h.changes).toEqual([true]);
    expect(h.pending()).toBe(1);
    h.watch.dispose();
    expect(h.pending()).toBe(0);
    h.advance(LOGIN_HOLD_MAX_MS);
    expect(h.changes).toEqual([true]);
  });
});
