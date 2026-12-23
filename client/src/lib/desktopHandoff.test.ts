// @covers OSLINK-02
import { describe, expect, test } from 'bun:test';
import { desktopHandoffPath } from './desktopHandoff';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0 Safari/537.36';

/** A tab that just arrived on a card link, with what one case changes. */
function tab({ referrer = '', history = 1, type = 'navigate', userAgent = MAC, maxTouchPoints = 0, framed = false, pane = false, stamped = false } = {}): Window {
  const win = {
    __topicsConsoleInstalled: pane,
    navigator: { userAgent, maxTouchPoints },
    location: { pathname: '/task/abc', search: '', origin: 'https://127.0.0.1:3333' },
    history: { length: history },
    performance: { getEntriesByType: () => [{ type }] },
    document: { referrer, querySelector: () => (stamped ? {} : null) },
  } as { self?: unknown; top?: unknown };
  win.self = win;
  win.top = framed ? {} : win;
  return win as unknown as Window;
}

describe('which page offers its link to the desktop app', () => {
  test('a link from outside does, also from another site', () => {
    expect(desktopHandoffPath(tab(), false)).toBe('/task/abc');
    expect(desktopHandoffPath(tab({ referrer: 'https://mail.example.com/' }), false)).toBe('/task/abc');
  });

  test('browsing inside Topics does not, not even in a new tab', () => {
    expect(desktopHandoffPath(tab({ referrer: 'https://127.0.0.1:3333/' }), false)).toBeNull();
    expect(desktopHandoffPath(tab({ history: 2 }), false)).toBeNull();
    expect(desktopHandoffPath(tab({ type: 'reload' }), false)).toBeNull();
  });

  test('a framed page, a page of the app browser pane and a navigation started in Topics do not', () => {
    expect(desktopHandoffPath(tab({ framed: true }), false)).toBeNull();
    expect(desktopHandoffPath(tab({ pane: true }), false)).toBeNull();
    expect(desktopHandoffPath(tab({ stamped: true }), false)).toBeNull();
  });

  test('the shell itself, a phone and an iPad do not', () => {
    expect(desktopHandoffPath(tab(), true)).toBeNull();
    expect(desktopHandoffPath(tab({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), false)).toBeNull();
    expect(desktopHandoffPath(tab({ maxTouchPoints: 5 }), false)).toBeNull();
  });
});
