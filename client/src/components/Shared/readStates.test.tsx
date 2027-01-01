/**
 * @covers PANELOAD-09, PANELOAD-10, PROFILE-08, CONTRAST-02
 *
 * «There is nothing» is said only of data that was read. The views are drawn
 * with their source still on its way, failed and empty, and the words are the
 * catalogue's: every assertion here is about a sentence the person reads.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __resetBoardTasks, setBoardTasks } from '../../lib/boardTasksStore';
import { addCatalogue } from '../../lib/i18n';
import ACCOUNTS_IT from '../../lib/i18n-accounts-it';
import AGENTS_IT from '../../lib/i18n-agents-it';
import AUTOMATIONS_IT from '../../lib/i18n-automations-it';
import HUB_USAGE_IT from '../../lib/i18n-hub-usage-it';
import SETTINGS_IT from '../../lib/i18n-settings-it';
import { mount, type Harness } from '../../test/reactHarness';
import { NowView } from '../Agents/NowView';
import { AutomationsView } from '../Automations/AutomationsView';
import { HubState } from '../Automations/AutomationsHead';
import { UsageWho } from '../Dashboard/UsageWho';
import { SelfProfile } from '../Profile/SelfProfile';
import { PrivacySection } from '../Profile/PrivacySection';

for (const words of [ACCOUNTS_IT, AGENTS_IT, AUTOMATIONS_IT, HUB_USAGE_IT, SETTINGS_IT]) addCatalogue('it', words);

type State = 'reading' | 'ok' | 'failed';
const STATES: State[] = ['reading', 'failed', 'ok'];
const source = (state: State) => ({ state, reread: () => {} });

const NOW = Date.UTC(2026, 11, 27, 9);
const clock = { time: () => '03:17', dayTime: () => 'oggi 03:17', day: () => 'oggi' };
const hub = (over: object = {}) => ({ hubDown: false, model: null, readAt: null, rows: [], calendar: [], fixing: new Set(), retry: async () => {}, ...over });

/** The Agents page of an installation without a hub, its own jobs in the state asked. */
function page(state: State) {
  const src = source(state);
  return {
    now: NOW, clock, hubPresent: false, hub: hub(), items: [], forPerson: [], faults: [], check: null, reg: null, groups: [], channels: [], channelsDown: null,
    activity: { days: 7, rows: [], turns: [] }, channelProjects: { projects: [], reload: async () => {} },
    jobs: { jobs: state === 'ok' ? [] : null, failing: state === 'failed', error: null, reload: async () => {}, clearError: () => {} },
    registry: { reg: null, load: async () => {}, note: null, clearNote: () => {} },
    sources: { hub: source('ok'), jobs: src, registry: src, check: src, activity: src },
  };
}

const realFetch = globalThis.fetch;
let harness: Harness | null = null;
afterEach(() => { harness?.unmount(); harness = null; globalThis.fetch = realFetch; __resetBoardTasks(); });
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('reading, not read and empty are three different things', () => {
  for (const state of STATES) {
    test(`«Now», ${state}`, () => {
      if (state === 'ok') setBoardTasks([]); // what waits for the person is also cards: they are read, and there are none
      const html = renderToStaticMarkup(createElement(NowView, { page: page(state) } as unknown as ComponentProps<typeof NowView>));
      expect(html.includes('Niente aspetta te')).toBe(state === 'ok');
      expect(html.includes('Nessuno sta lavorando')).toBe(state === 'ok');
      expect(html.includes('Riprova')).toBe(state === 'failed');
    });

    if (state === 'ok') test('«Now» does not say that nothing waits while the cards are still on their way', () => {
      const html = renderToStaticMarkup(createElement(NowView, { page: page(state) } as unknown as ComponentProps<typeof NowView>));
      expect(html.includes('Niente aspetta te')).toBe(false);
    });

    test(`the automations, ${state}`, () => {
      const html = renderToStaticMarkup(createElement(AutomationsView, { page: page(state) } as unknown as ComponentProps<typeof AutomationsView>));
      expect(html.includes('automations-none')).toBe(state === 'ok');
      expect(html.includes('Riprova')).toBe(state === 'failed');
    });

    test(`the projects of Consumi, ${state}`, () => {
      const use = { read: true, total: 0, days: 7, pendingDays: 0, readFromMs: 0, sinceMs: 0, week: [], views: { project: [], account: [], model: [], person: [] } };
      const props = { use: state === 'ok' ? use : null, source: source(state), days: 7, onDays: () => {}, projects: [], activeAccount: null, knownAccounts: null, usage: null };
      const html = renderToStaticMarkup(createElement(UsageWho, props as unknown as ComponentProps<typeof UsageWho>));
      expect(html.includes('Nessuno, negli ultimi 7 giorni')).toBe(state === 'ok');
      expect(html.includes('Riprova')).toBe(state === 'failed');
    });
  }
});

describe('your own profile that could not be read', () => {
  const click = (h: Harness, label: string) => {
    const node = h.last().hosts.find((n) => n.type === 'button' && JSON.stringify(n.props.children ?? '').includes(label));
    if (!node) throw new Error(`no button «${label}» in: ${h.last().text}`);
    (node.props.onClick as (e: object) => void)({ stopPropagation() {}, preventDefault() {} });
  };

  test('says why, offers «Riprova», and asks again', async () => {
    let calls = 0;
    globalThis.fetch = (async (url: string) => {
      if (!String(url).includes('/people')) return answer(200, {});
      calls += 1;
      return calls === 1 ? answer(500, { error: 'database is locked' }) : answer(200, { people: [] });
    }) as unknown as typeof fetch;
    harness = mount(createElement(SelfProfile, { open: null, onOpen: () => {} } as unknown as ComponentProps<typeof SelfProfile>));
    await settle();
    expect(harness.last().text).toContain('database is locked');
    click(harness, 'Riprova');
    await settle();
    expect(calls).toBe(2);
    // Read, and nobody in it: the third answer, with its accent.
    expect(harness.last().text).toContain('Questo profilo non è disponibile.');
  });

  test('privacy says the same instead of «not available»', async () => {
    globalThis.fetch = (async () => answer(500, { error: 'database is locked' })) as unknown as typeof fetch;
    harness = mount(createElement(PrivacySection));
    await settle();
    expect(harness.last().text).toContain('Riprova');
    expect(harness.last().text).not.toContain('Questo profilo');
  });
});

test('the automations say their freshness with the one formula', () => {
  const data = hub({ hubPresent: true, readAt: Date.now(), model: { checkedAt: Date.now(), stale: false, sources: [], providers: [] } });
  const html = renderToStaticMarkup(createElement(HubState, { data, clock } as unknown as ComponentProps<typeof HubState>));
  expect(html).toContain('aggiornato ora');
});

describe('small text in Consumi and Account uses the approved tones', () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');
  // `.dark .text-primary` never matches it: the text stayed #0066ff, 3.26 on dark.
  for (const path of ['Dashboard/HubUsageSection.tsx', 'Dashboard/HubUsageBoxes.tsx', 'Dashboard/HubUsageMore.tsx', 'Dashboard/UsageLeft.tsx', 'Dashboard/UsageWho.tsx', 'Dashboard/UsageSpeed.tsx', 'Accounts/accountCardParts.tsx', '../lib/popoverStyles.ts']) {
    test(path, () => {
      expect(read(path)).not.toMatch(/text-[\w/-]+ dark:text-primary(?!-)/);
      expect(read(path)).not.toContain('text-emerald-600');
    });
  }
});
