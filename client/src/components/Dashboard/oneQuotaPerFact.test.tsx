/**
 * @covers HUBBR-10, HUBBR-12
 *
 * An estimated share of the week never sits beside the READ share of the same
 * thing: the two are measured differently and contradict each other (100
 * against 65 on one account, 246.7 against 178.5 on one project). Where the
 * reading is on screen, the rest speaks in tokens.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QUOTA_SURFACES } from '../../../../shared/usage-shapes';
import type { HubUsage } from '../../lib/hubUsage';
import { addCatalogue } from '../../lib/i18n';
import ACCOUNTS_IT from '../../lib/i18n-accounts-it';
import { mount, type Harness } from '../../test/reactHarness';
import { adoptQuotaRate } from '../../state/quotaRate';
import { WindowTrail } from '../Accounts/AccountInsights';
import { ProjectUsagePanel } from '../Sidebar/ProjectUsagePanel';
import { readProxyAccounts } from '../../lib/accountQuotas';
import HUB_USAGE_IT from '../../lib/i18n-hub-usage-it';
import { quotaAnswer } from '../../lib/quotaUse';
import { UsageLeft } from './UsageLeft';
import { ByRepo } from './HubUsageMore';

addCatalogue('it', ACCOUNTS_IT);
addCatalogue('it', HUB_USAGE_IT);
const ESTIMATE = /≈|<0,01%/;
const tr = (key: string, vars?: Record<string, string | number>) => `${key} ${Object.values(vars ?? {}).join(' ')}`;
// What the surfaces used to be handed; spread, so a component that no longer takes it still compiles.
const estimate = { quotaOf: () => '≈100%' };

const slice = { tokens: 750_000, listUsd: 75, requests: 6 };
const usage: HubUsage = {
  days: 7, sinceMs: 0, at: 1, unit: 'day', buckets: [0],
  totals: { tokens: 750_000, listUsd: 75, requests: 6, inputTokens: 1, outputTokens: 1 },
  models: [], accounts: [{ key: 'lavoro@example.com', ...slice }], series: [],
  coverage: { partial: false, fromMs: null },
  repos: [{ key: 'acme-web', ...slice, branches: [{ key: 'main', ...slice }] }],
  filter: { model: null, account: null, repo: null }, options: { models: [], accounts: [], repos: [] },
};

const realFetch = globalThis.fetch;
let harness: Harness | null = null;
afterEach(() => { harness?.unmount(); harness = null; globalThis.fetch = realFetch; adoptQuotaRate(null); });

describe('one quota per fact', () => {
  test('an account says what is left of its read week, and no estimate beside it', () => {
    const now = Date.now();
    const accounts = readProxyAccounts({ profiles: [{ name: 'p1', label: 'lavoro@example.com', isActive: true, rateLimits: { sevenD: { utilization: 0.65, reset: now / 1000 + 86_400 } } }] }, now)!.accounts;
    const pace = { pointsPerHour: 1, hoursRead: 24, lastReadMs: now, reliable: true };
    const props = { accounts, metered: [], answer: quotaAnswer(accounts, pace, now), pace, switches: true, source: { state: 'ok', reread: () => {} }, now };
    const html = renderToStaticMarkup(createElement(UsageLeft, props as ComponentProps<typeof UsageLeft>));
    expect(html).toContain('35%');
    expect(html).toContain('La quota basta fino al rinnovo');
    expect(html).not.toMatch(ESTIMATE);
  });

  test('under a window of «Account e quote» the figures and each slice speak in tokens', () => {
    const band = { fromMs: 0, toMs: 1, kind: 'mine' as const, tokens: 750_000, requests: 6, usd: 75, deltaPct: null };
    const window = { bands: [band], tokens: 750_000, usd: 75, requests: 6, io: 1, cache: 1, externalShare: 0, coverage: 1 };
    const props = { window, trend: [], span: 'week' as const, readAt: 1, ...estimate };
    const html = renderToStaticMarkup(createElement(WindowTrail, props as ComponentProps<typeof WindowTrail>));
    expect(html).toContain('750 k token interni · ultimi 7 giorni');
    expect(html).toContain('750 k token passati dal proxy (6 richieste)');
    expect(html).not.toMatch(ESTIMATE);
  });

  test('a folder says its tokens: its project has a read share in the box above', () => {
    const props = { usage, tr, ...estimate };
    const html = renderToStaticMarkup(createElement(ByRepo, props as ComponentProps<typeof ByRepo>));
    expect(html).toContain('acme-web');
    expect(html).not.toMatch(ESTIMATE);
  });

  test('under the quota table a project and the side calls are tokens only', async () => {
    adoptQuotaRate(0.05);
    const surface = { points24h: 10, points7d: 246.7 };
    const answers: Record<string, unknown> = {
      '/api/usage/projects/quota': {
        quotaHistory: true,
        projects: [{
          projectId: 'p1', projectPath: '/w/acme-web', points24h: 10, points7d: 246.7, weighted7d: 1, limit: null, topChats: [],
          surfaces: Object.fromEntries(QUOTA_SURFACES.map((k) => [k, surface])),
        }],
      },
      '/api/usage/projects?': {
        range: '7d', cachedAt: '2026-12-24T20:00:00.000Z',
        projects: [{
          projectId: 'p1', projectPath: '/w/acme-web', totalTokens: 9_000_000, chatTokens: 9_000_000, taskTokens: 0,
          messageCount: 4, taskCount: 0, costUsd: 3_570, unpricedMessages: 2, estimatedMessages: 3,
        }],
        totals: { totalTokens: 9_000_000 },
        cost: { partial: true, excluded: { taskTokens: 5, models: ['x'] }, estimated: { usd: 40, messages: 3 } },
        sideCalls: {
          calls: 4, unmeasured: 1, unpriced: 1, failed: 0, costUsd: 12,
          byPurpose: [{ purpose: 'chat-name', calls: 4, unmeasured: 1, costUsd: 12, tokens: 12_000 }],
        },
      },
    };
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      const key = Object.keys(answers).find((k) => url.includes(k));
      return new Response(JSON.stringify(key ? answers[key] : { sessions: [] }), { headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    harness = mount(createElement(ProjectUsagePanel, { range: '7d', onRange: () => {} }));
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
    const { hosts, text } = harness.last();
    const titles = hosts.map((h) => String(h.props.title ?? '')).join('\n');
    expect(text).toContain('acme-web');
    expect(text).toContain('247');
    expect(text).toMatch(/9\sMln/);
    expect(text).toContain('12 k token');
    expect(`${text}\n${titles}`).not.toMatch(ESTIMATE);
    // Notes about a quota column that is gone would explain a figure nobody sees.
    expect(hosts.some((h) => ['usage-partial', 'usage-estimated'].includes(String(h.props['data-testid'])))).toBe(false);
  });
});
