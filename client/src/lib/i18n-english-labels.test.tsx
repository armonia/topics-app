/**
 * The card, the phone bar, the Git history and the sidebar groups are MOUNTED with
 * the app in English: the whole e2e suite runs in Italian, so a hard-coded Italian
 * word breaks nothing there.
 *
 * @covers I18N-07
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ensureLocaleLoaded } from './i18n';
import { Card } from '../components/Board/Card';
import { MobileChromeBar } from '../components/Sidebar/MobileChromeBar';
import { CommitHistory } from '../components/Git/CommitHistory';
import { useSpaceCards } from '../components/Sidebar/useSpaceCards';

const ITALIAN = /Urgente|\bAlta\b|\bMedia\b|\bBassa\b|\bMinima\b|Cerca|Profilo|Cronologia|Principale|Gruppo|Apri la|Torna alla/;

/** What a person reads or hears: the text and the spoken or hovered labels, not class names. */
function words(html: string): string {
  const labels = [...html.matchAll(/(?:title|aria-label|placeholder)="([^"]*)"/g)].map((m) => m[1]);
  return [html.replace(/<[^>]*>/g, ' '), ...labels].join(' ');
}

const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

beforeAll(async () => {
  const store = new Map([['app-settings', JSON.stringify({ language: 'en' })]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  });
  await ensureLocaleLoaded('en');
});

afterAll(() => {
  if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

const noop = () => {};

function SidebarGroupNames() {
  return <ul>{useSpaceCards().map((c) => <li key={c.id}>{c.name}</li>)}</ul>;
}

describe('the labels in an English app', () => {
  test.each([0, 1, 3, 4])('a board card of priority %i', (priority) => {
    const task = {
      id: 'aaaaaaaa-0000-0000-0000-000000000000', projectId: 'p1', text: 'Fix the header', description: '',
      status: 'todo', priority, labels: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      comments: [], commentCount: 0, subtaskCount: 0, subtaskDoneCount: 0, attempts: 0,
    };
    const props = { task, onOpen: noop, onError: noop, onRefetch: noop, onOpenTopic: noop } as unknown as Parameters<typeof Card>[0];
    const read = words(renderToStaticMarkup(<Card {...props} />));
    expect(read).toContain(['Minimal', 'Low', 'Medium', 'High', 'Urgent'][priority]!);
    expect(read).not.toMatch(ITALIAN);
  });

  test('the phone bar', () => {
    const read = words(renderToStaticMarkup(
      <MobileChromeBar onSearch={noop} addSlot={null} boardInFront={false} onToggleBoard={noop}
        onOpenProfile={noop} mobile hidden={false} waitingCount={0} onNextWaiting={noop} />,
    ));
    expect(read).toContain('Search');
    expect(read).toContain('Profile');
    expect(read).not.toMatch(ITALIAN);
  });

  test('the Git history', () => {
    const read = words(renderToStaticMarkup(<CommitHistory projectPath="/tmp/repo" />));
    expect(read).toContain('History');
    expect(read).not.toMatch(ITALIAN);
  });

  test('the default group in the sidebar', () => {
    const read = words(renderToStaticMarkup(<SidebarGroupNames />));
    expect(read).toContain('Main');
    expect(read).not.toMatch(ITALIAN);
  });
});
