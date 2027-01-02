/**
 * A turn that starts is told by this window's stream and then by the server's
 * registry. The surfaces that list who works redraw for it once, not twice.
 *
 * @covers FEEDCOST-10
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mount } from '../test/reactHarness';
import type { Topic } from '../types';
import { TopicsProvider } from '../contexts/TopicsContext';
import { signalsActions, useProjectLoading } from './signals';

const nobody = () => { signalsActions.setLiveStreamTopics(new Set()); signalsActions.setHydratedStreamTopics(new Set()); };
beforeEach(nobody);
afterEach(nobody);

test('a turn heard from both sources redraws a project row once at its start and once at its end', () => {
  const topics = { a: { id: 'a', name: 'a', sessionKey: 'topic:a', projectPath: '/p' } as unknown as Topic };
  let draws = 0;
  let loading = false;
  function Row(): null { draws++; loading = useProjectLoading('/p'); return null; }
  const row = mount(<TopicsProvider topics={topics} terminalSessions={[]}><Row /></TopicsProvider>);
  try {
    draws = 0;
    signalsActions.setLiveStreamTopics(new Set(['a']));
    signalsActions.setHydratedStreamTopics(new Set(['a']));
    expect({ loading, draws }).toEqual({ loading: true, draws: 1 });

    signalsActions.setLiveStreamTopics(new Set());
    expect({ loading, draws }).toEqual({ loading: true, draws: 1 });
    signalsActions.setHydratedStreamTopics(new Set());
    expect({ loading, draws }).toEqual({ loading: false, draws: 2 });
  } finally { row.unmount(); }
});
