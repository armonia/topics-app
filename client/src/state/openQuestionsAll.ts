/**
 * Every open question of every chat, in one store: the bell lists them beside
 * what else waits for the person. Read once, then kept live by the
 * `open-questions:updated` frames (the whole list of one chat each).
 */
import { useSyncExternalStore } from 'react';
import type { OpenQuestion } from '../types';
import { openQuestionApi } from '../lib/api';

let all: readonly OpenQuestion[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly OpenQuestion[]): void {
  // Same list again: no listener wakes, so the app does not re-render for nothing.
  if (next.length === all.length && next.every((q, i) => q === all[i])) return;
  all = next;
  for (const l of listeners) l();
}

/** The frame of one chat replaces that chat's questions and leaves the others. */
export function setChatOpenQuestions(topicId: string, questions: readonly OpenQuestion[]): void {
  publish([...all.filter((q) => q.topicId !== topicId), ...questions]);
}

export function loadAllOpenQuestions(): void {
  openQuestionApi.listAll().then((data) => publish(data?.questions ?? [])).catch(() => { /* the socket keeps it current */ });
}

export function useAllOpenQuestions(): readonly OpenQuestion[] {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => all,
  );
}
