/**
 * THE ACTION FRAMES BUILD NO INDEX OF THEIR OWN.
 *
 * A `stream:action` frame may name its chat by session key only. The hook used to
 * keep a map of every topic for that, built again at each topic change: 3.4 MB in
 * WebKit with 16,000 topics. It reads the shared index now (`topicBySessionKey`),
 * which survives a change that moves no key.
 *
 * @covers ATTN-COST-01
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createElement, useEffect, useState } from 'react';
import { mount } from '../test/reactHarness';
import type { Topic, WSMessage } from '../types';
import { __resetAgentActions, useAgentActionStore } from './agentActions';
import { useSignalsSync } from './useSignalsSync';

const N = 2_000;
const setOf = Map.prototype.set;
const realFetch = globalThis.fetch;
beforeEach(() => {
  __resetAgentActions();
  globalThis.fetch = (async () => new Response('{"sessions":[]}', { status: 200 })) as unknown as typeof fetch;
});
afterEach(() => { Map.prototype.set = setOf; globalThis.fetch = realFetch; __resetAgentActions(); });

const NO_SESSIONS = new Map();
const NO_TERMINALS: never[] = [];
const notStreaming = () => false;
const ignore = () => {};

test('ten topic changes, a frame by session key after each: no topic is indexed again', () => {
  let topics: Record<string, Topic> = {};
  for (let i = 0; i < N; i++) topics[`t${i}`] = { id: `t${i}`, name: `t${i}`, sessionKey: `topic:t${i}`, archived: i % 20 !== 0 } as Topic;
  const handlers = new Set<(msg: WSMessage) => void>();
  const onWSMessage = (h: (msg: WSMessage) => void) => { handlers.add(h); return () => { handlers.delete(h); }; };
  const act = (sessionKey: string, action: string) => {
    for (const h of handlers) h({ type: 'stream:action', sessionKey, action } as unknown as WSMessage);
  };
  let change: (next: Record<string, Topic>) => void = ignore;
  const App = () => {
    const [now, setNow] = useState(topics);
    useEffect(() => { change = setNow; }, []);
    useSignalsSync({ topics: now, claudeSessions: NO_SESSIONS, terminalSessions: NO_TERMINALS, isSessionStreaming: notStreaming, reconcileServerStreams: ignore, onWSMessage });
    return null;
  };
  const h = mount(createElement(App));
  const actionOf = (id: string) => useAgentActionStore.getState().actions.get(id)?.action;
  act('topic:t3', 'think');
  expect(actionOf('t3')).toBe('think');

  let indexed = 0;
  Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
    if (typeof k === 'string' && k.startsWith('topic:')) indexed++;
    return setOf.call(this, k, v);
  } as typeof setOf;
  for (let i = 0; i < 10; i++) {
    topics = { ...topics, t5: { ...topics.t5, name: `renamed ${i}` } };
    change(topics);
    act(`topic:t${100 + i}`, 'think');
    expect(actionOf(`t${100 + i}`)).toBe('think');
  }
  expect(indexed).toBe(0);
  Map.prototype.set = setOf;

  // The key of the current map, not of the first one.
  change({ ...topics, t7: { ...topics.t7, sessionKey: 'topic:moved' } });
  act('topic:t7', 'think');
  expect(actionOf('t7')).toBeUndefined();
  act('topic:moved', 'think');
  expect(actionOf('t7')).toBe('think');
  h.unmount();
});
