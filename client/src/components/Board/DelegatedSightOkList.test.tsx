/**
 * The person must be able to reread every delegated close in one list, and the
 * settings panel must actually show it.
 * @covers LAND-25
 */
import { describe, test, expect } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { DelegatedSightOkRows } from './DelegatedSightOkList';
import { BoardSettingsPanel } from './BoardSettingsPanel';
import type { BoardSettings } from '../../lib/board';

const item = { taskId: 't1', text: 'Fix the header', note: 'Ok a vista delegato: reviewer r1, verdict unire, proof shot.png', at: '2026-12-16T10:00:00Z' }; // allow-italian: the note text as the server writes it

describe('DelegatedSightOkRows', () => {
  test('every close is listed with its card, reviewer note and time', () => {
    const html = renderToStaticMarkup(<DelegatedSightOkRows items={[item, { ...item, taskId: 't2', text: 'Other card' }]} />);
    expect(html).toContain('Fix the header');
    expect(html).toContain('Other card');
    expect(html).toContain('reviewer r1, verdict unire, proof shot.png');
    expect(html).toContain('2026-12-16T10:00:00Z');
  });
  test('empty and loading states are distinct', () => {
    expect(renderToStaticMarkup(<DelegatedSightOkRows items={[]} />)).not.toContain('delegated-sight-ok-list');
    expect(renderToStaticMarkup(<DelegatedSightOkRows items={null} />)).not.toBe(renderToStaticMarkup(<DelegatedSightOkRows items={[]} />));
  });
});

describe('BoardSettingsPanel', () => {
  test('mounts the delegated closes list', () => {
    const s = { projectId: 'p1', dispatchEffort: 'medium', dispatchUseWorktree: true, delegateSightOk: true, reviewChecks: [], dispatchMcp: 'bridge-only', dispatchModel: 'topics:claude-opus-5', dispatchFanOut: 1, autoExpireHours: 24 } as unknown as BoardSettings;
    const html = renderToStaticMarkup(<BoardSettingsPanel projectId="p1" settings={s} dispatchOn models={['claude-opus-5']} onToggleDispatch={() => {}} onChanged={() => {}} onClose={() => {}} onError={() => {}} />);
    expect(html).toContain('Chiusure delegate');
  });
});
