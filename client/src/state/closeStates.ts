/**
 * The close verdict of every open chat, in one store (CHAT-CLOSE-02): can it be
 * archived, or what does it wait for. The server computes it
 * (`shared/close-state.ts`); here it is read once, then kept live by the
 * `close-state:updated` frames, each one the whole verdict of one chat.
 */
import { useSyncExternalStore } from 'react';
import type { CloseState } from '../../../shared/close-state';
import { closeStateApi } from '../lib/api';

let states: Readonly<Record<string, CloseState>> = {};
const listeners = new Set<() => void>();
// The frame count at which each chat last received its verdict: a read already
// in flight when a frame lands is older than the frame and must not replace it.
let frames = 0;
const lastFrameOf = new Map<string, number>();

function publish(next: Readonly<Record<string, CloseState>>): void {
  states = next;
  for (const l of listeners) l();
}

/** The frame of one chat replaces that chat's verdict; null takes it away. */
export function setCloseState(topicId: string, state: CloseState | null): void {
  frames += 1;
  lastFrameOf.set(topicId, frames);
  const { [topicId]: _previous, ...rest } = states;
  publish(state ? { ...rest, [topicId]: state } : rest);
}

export function loadCloseStates(): void {
  const framesAtRead = frames;
  closeStateApi.listAll().then((data) => {
    const next: Record<string, CloseState> = { ...data.states };
    for (const [topicId, frame] of lastFrameOf) {
      if (frame <= framesAtRead) continue;
      const framed = states[topicId];
      if (framed) next[topicId] = framed;
      else delete next[topicId];
    }
    publish(next);
  }).catch(() => { /* the socket keeps it current */ });
}

/** The verdict of one chat right now, the snapshot the hook below renders. */
export function readCloseState(topicId: string): CloseState | undefined {
  return states[topicId];
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** Every verdict, for a row that sums others. */
export const useCloseStates = (): Readonly<Record<string, CloseState>> => useSyncExternalStore(subscribe, () => states);

/** Undefined when the chat has no verdict: nothing is said about closing it. */
export function useCloseState(topicId: string): CloseState | undefined {
  return useSyncExternalStore(subscribe, () => readCloseState(topicId));
}
