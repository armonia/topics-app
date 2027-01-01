/**
 * The open bell with a hub that stopped answering: the band with «Retry», the
 * number and «Other» marked as partial with «+», and the same number as the
 * rows. The real panel runs on the hook runtime of `test/reactHarness`, with a
 * ledger handed to it.
 *
 * @covers HUBBR-06
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { installFakeWindow, uninstallFakeWindow } from '../../test/fakeWindow';
import { mount, type RenderPass } from '../../test/reactHarness';
import type { BellEntry } from '../../lib/bellGroups';
import type { InboxItem } from '../../lib/inboxModel';
import { TabNotificationProvider, useTabNotifications } from '../../hooks/useTabNotifications';

// Held in constants: the live bindings follow the mock, these keep the real ones.
const realModule = { TabNotificationProvider, useTabNotifications };
let answering = false;

const entry = (n: number): BellEntry => ({
  key: `topic:${n}`,
  source: 'topics',
  item: { subject: `topic:${n}`, kind: 'chat', id: `${n}`, title: `Sample ${n}`, detail: '', reason: 'question', since: 1, tier: 'needs-you', seen: {} } as unknown as InboxItem,
});

const ledger = () => ({
  model: { waiting: [], finished: [], working: [] },
  layout: { top: [entry(1)], failed: [], groups: [{ key: 'decisions', entries: [entry(2), entry(3)] }], other: [{ key: 'cards', entries: [entry(4)] }], finished: [], total: 3 },
  total: 3,
  tone: 'quiet',
  hub: { present: true, answering, downSince: null, unread: [], jarvis: null },
});

beforeAll(() => {
  installFakeWindow();
  // What the panel's hooks touch on a mount, beyond the fake window.
  Object.assign(globalThis.document, { addEventListener: () => {}, removeEventListener: () => {}, documentElement: {} });
  Object.assign(globalThis, { getComputedStyle: () => ({ getPropertyValue: () => '' }), cancelAnimationFrame: () => {}, requestAnimationFrame: () => 0 });
  mock.module('../../hooks/useTabNotifications', () => ({ ...realModule, useTabNotifications: () => ({ bell: ledger() }) }));
});

afterAll(() => {
  mock.module('../../hooks/useTabNotifications', () => realModule);
  delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
  delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  uninstallFakeWindow();
});

async function drawPanel(): Promise<RenderPass> {
  const { default: InboxPanel } = await import('./InboxPanel');
  const panel = mount(<InboxPanel model={{ waiting: [], finished: [], working: [] }} onWSMessage={() => () => {}} onClose={() => {}} />);
  const pass = panel.last();
  panel.unmount();
  return pass;
}

const hosts = (pass: RenderPass, testId: string) => pass.hosts.filter((h) => h.props['data-testid'] === testId);
const written = (pass: RenderPass, testId: string) => hosts(pass, testId).map((h) => [h.props.children].flat().join(''));
const otherCount = (pass: RenderPass) => pass.components.find((c) => c.name === 'OtherSection')!.props.count;

describe('HUBBR-06: the bell with a silent hub', () => {
  test('the band with «Retry», the number and «Other» marked «+», the number still the sum of the rows', async () => {
    answering = false;
    const pass = await drawPanel();
    expect(hosts(pass, 'bell-hub-down')).toHaveLength(1);
    expect(hosts(pass, 'bell-hub-retry')).toHaveLength(1);
    expect(written(pass, 'inbox-now-count')).toEqual(['3+']);
    expect(otherCount(pass)).toBe('1+');
    expect(hosts(pass, 'inbox-empty')).toHaveLength(0);
    const sum = [...hosts(pass, 'inbox-waiting'), ...hosts(pass, 'bell-failed'), ...hosts(pass, 'bell-then')].reduce((n, h) => n + Number(h.props['data-count']), 0);
    expect(sum).toBe(3);
  });

  test('a hub that answers carries no band and no «+»', async () => {
    answering = true;
    const pass = await drawPanel();
    expect(hosts(pass, 'bell-hub-down')).toHaveLength(0);
    expect(written(pass, 'inbox-now-count')).toEqual(['3']);
    expect(otherCount(pass)).toBe('1');
  });
});
