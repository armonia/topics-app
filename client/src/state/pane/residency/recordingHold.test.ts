/**
 * A PROJECT IS NOT UNMOUNTED WHILE SOMEONE IS SPEAKING IN IT.
 *
 * The audio of a voice note and of a dictation exists only in the component
 * that records it. The real hooks, a fake microphone, the real registry.
 *
 * @covers LEAK-02
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../../../test/reactHarness';
import { useVoiceRecording } from '../../../components/Chat/useVoiceRecording';
import { useDictation } from '../../../hooks/useDictation';
import { PaneKeysContext } from './holds';
import { __resetResidency, __residencyDebug } from './registry';

class FakeRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  mimeType = 'audio/webm';
  onstop: (() => void) | null = null;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.onstop?.(); }
}
const g = globalThis as unknown as Record<string, unknown>;
const saved: Record<string, PropertyDescriptor | undefined> = {};
function put(name: string, value: unknown) {
  saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

beforeEach(() => {
  __resetResidency();
  put('MediaRecorder', FakeRecorder);
  put('window', new EventTarget()); // the speech hook reads it on mount
  put('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) }, language: 'en' });
  put('fetch', async () => Response.json({ available: true, provider: 'fake', model: 'fake', realtime: false }));
});
afterEach(() => {
  for (const [name, d] of Object.entries(saved)) {
    if (d) Object.defineProperty(globalThis, name, d);
    else delete g[name];
  }
  __resetResidency();
});

const CHAIN = ['project:a', 'chat-1'];
const settle = () => new Promise<void>((r) => setTimeout(r, 20));
const held = () => Object.keys(__residencyDebug().holds).sort();

test('a voice note holds the chat and its project while it records, and lets go after', async () => {
  let voice!: ReturnType<typeof useVoiceRecording>;
  const Chat = () => {
    const recording = useVoiceRecording(async () => true, 's', false, () => {});
    useEffect(() => { voice = recording; });
    return null;
  };
  const h = mount(createElement(PaneKeysContext.Provider, { value: CHAIN }, createElement(Chat)));
  try {
    expect(held()).toEqual([]);
    await voice.startRecording();
    await settle();
    expect(held()).toEqual(['chat-1', 'project:a']);
    await voice.stopRecording(); // nothing was said: dropped, and said so
    await settle();
    expect(held()).toEqual([]);
  } finally {
    h.unmount();
  }
});

test('a dictation holds the chat and its project while it listens', async () => {
  let dictation!: ReturnType<typeof useDictation>;
  const Chat = () => {
    const listening = useDictation({ onText: () => {} });
    useEffect(() => { dictation = listening; });
    return null;
  };
  const h = mount(createElement(PaneKeysContext.Provider, { value: CHAIN }, createElement(Chat)));
  try {
    await settle();
    expect(held()).toEqual([]);
    dictation.start();
    await settle();
    expect(held()).toEqual(['chat-1', 'project:a']);
  } finally {
    h.unmount();
  }
  expect(held()).toEqual([]);
});
