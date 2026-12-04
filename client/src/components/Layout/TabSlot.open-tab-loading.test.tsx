/**
 * THE LOADING GLYPH SHOWS ON A TAB EVEN WHEN IT IS THE OPEN ONE.
 *
 * The project tab used to switch its rollup off while selected, so an open
 * project that was working showed no spinner on its tab.
 *
 * @covers ATTN-18
 */
import { test, expect, beforeEach } from 'bun:test';
import { mount } from '../../test/reactHarness';
import { useAttentionStore } from '../../state/attention';
import { signalsActions, useSignalsStore } from '../../state/signals';
import { TopicsProvider } from '../../contexts/TopicsContext';
import { PendingActionProvider } from '../../contexts/PendingActionContext';
import { TabSlot } from './TabSlot';

(useAttentionStore as unknown as { getInitialState: unknown }).getInitialState = useAttentionStore.getState;
(useSignalsStore as unknown as { getInitialState: unknown }).getInitialState = useSignalsStore.getState;

const topics = { t1: { id: 't1', projectPath: '/p' } } as unknown as Record<string, never>;

beforeEach(() => signalsActions.setLiveStreamTopics(new Set()));

function signalOf(): string | undefined {
  const h = mount(
    <TopicsProvider topics={topics} terminalSessions={[]}>
      <PendingActionProvider>
        {/* The open tab: the old prop that switched the rollup off while selected. */}
        <TabSlot paneId="p1" type="project" label="P" projectPath="/p" {...{ selected: true }} freeze={null} attention={0} onFill={false} closable onClose={() => {}} />
      </PendingActionProvider>
    </TopicsProvider>,
  );
  const host = h.last().hosts.find((n) => n.props['data-testid'] === 'pane-tab-slot');
  h.unmount();
  return host?.props['data-signal'] as string | undefined;
}

test('an open project tab whose chat streams shows the working signal, and drops it when done', () => {
  signalsActions.setLiveStreamTopics(new Set(['t1']));
  expect(signalOf()).toBe('working');
  signalsActions.setLiveStreamTopics(new Set());
  expect(signalOf()).not.toBe('working');
});
