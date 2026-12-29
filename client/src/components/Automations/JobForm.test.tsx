/**
 * «Cancel» drops what was typed, and a text rewritten meanwhile is not
 * overwritten by a kept draft.
 *
 * @covers AUTO-07
 * @covers TDRAFT-04
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { JobForm } from './JobForm';
import { emptyDraft, type JobDraft } from './scheduledJobForm';
import type { ScheduledJobsData } from './useScheduledJobs';
import { __resetTextDrafts, setFieldDraft } from '../../state/textDrafts';
import { installFakeWindow, uninstallFakeWindow } from '../../test/fakeWindow';
import { mount, type Harness } from '../../test/reactHarness';

beforeAll(() => {
  installFakeWindow();
  Object.assign(window, { innerWidth: 1440, innerHeight: 900, setTimeout, clearTimeout, setInterval, clearInterval, matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) });
  Object.assign(document, { documentElement: { style: {} }, addEventListener: () => {}, removeEventListener: () => {} });
  Object.assign(globalThis, { getComputedStyle: () => ({ getPropertyValue: () => '' }) });
});
beforeEach(() => { localStorage.clear(); __resetTextDrafts(); });
afterAll(() => { __resetTextDrafts(); uninstallFakeWindow(); delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle; });

const data = { jobs: [], error: null, clearError: () => {} } as unknown as ScheduledJobsData;
const draft = (prompt: string): JobDraft => ({ ...emptyDraft(), name: 'Brief', prompt });
const form = (prompt: string) => mount(<JobForm initial={draft(prompt)} id="j1" data={data} onDone={() => {}} />);
const field = (h: Harness) => h.last().hosts.find((n) => n.type === 'textarea')!.props as { value: string; onChange: (e: unknown) => void };
const conflicts = (h: Harness) => h.last().hosts.filter((n) => n.props['data-testid'] === 'draft-conflict').length;

describe('the text of an agent job', () => {
  test('«Cancel» throws the typed text away: reopening shows what is saved', () => {
    const first = form('Read the mail.');
    field(first).onChange({ target: { value: 'Delete the mail.' } });
    const cancel = first.last().hosts.find((n) => n.type === 'button' && /cancel|annulla/i.test(String(n.props.children)));
    (cancel!.props as { onClick: () => void }).onClick();
    first.unmount();
    const again = form('Read the mail.');
    expect(field(again).value).toBe('Read the mail.');
    again.unmount();
  });

  test('a text rewritten while a draft was kept is shown, not written over', () => {
    setFieldDraft('automation-prompt:j1', 'My half sentence', 'Read the mail.');
    const h = form('Read the mail and the calendar.');
    expect(conflicts(h)).toBe(1);
    h.unmount();
  });
});
