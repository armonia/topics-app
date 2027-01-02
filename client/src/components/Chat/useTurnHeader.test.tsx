/**
 * The turn's facts are a context every tool row reads: a piece that arrives
 * must not wake rows it did not touch.
 *
 * @covers CHAT-PERF-03
 */
import { expect, test } from 'bun:test';
import { useEffect, useState } from 'react';
import { mount } from '../../test/reactHarness';
import type { ChatMessage } from '../../types';
import type { TurnHeaderInfo } from './turnHeaderContext';
import { useTurnHeader } from './useTurnHeader';

test('a piece that arrives keeps the same turn facts, a new fact changes them', () => {
  const seen: TurnHeaderInfo[] = [];
  const live = { id: 'm', role: 'assistant', content: '', timestamp: '', partial: true } as ChatMessage;
  let set: (msg: ChatMessage) => void = () => {};
  function Bubble(): null {
    const [msg, setMsg] = useState(live);
    const header = useTurnHeader({ provider: 'claude-code' }, msg);
    useEffect(() => { set = setMsg; seen.push(header); }, [header]);
    return null;
  }
  const bubble = mount(<Bubble />);
  try {
    set({ ...live, content: 'one more piece' });
    expect(seen).toHaveLength(1);
    set({ ...live, content: 'done', latencyMs: 1200 });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ durationMs: 1200, failed: false });
  } finally { bubble.unmount(); }
});
