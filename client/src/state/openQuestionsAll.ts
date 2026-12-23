/**
 * Every open question of every chat, in one store: the bell lists them beside
 * what else waits for the person. Read once, then kept live by the
 * `open-questions:updated` frames (the whole list of one chat each).
 */
import { useSyncExternalStore } from 'react';
import type { OpenQuestion } from '../types';
import { openQuestionApi } from '../lib/api';
import { draftIds, dropDraft } from '../hooks/useDraft';

let all: readonly OpenQuestion[] = [];
const listeners = new Set<() => void>();
// The frame count at which each chat last received its list. A read already in
// flight when a frame lands answers with that chat as it was before: its rows
// for that chat are older than the frame and must not replace it.
let frames = 0;
const lastFrameOf = new Map<string, number>();

function publish(next: readonly OpenQuestion[]): void {
  // Same list again: no listener wakes, so the app does not re-render for nothing.
  if (next.length === all.length && next.every((q, i) => q === all[i])) return;
  all = next;
  for (const l of listeners) l();
}

/** A question the server no longer holds open leaves no half-written answer behind. */
function dropAnswerDrafts(ids: readonly string[]): void {
  for (const id of ids) dropDraft(`question:${id}`);
}

/** The frame of one chat replaces that chat's questions and leaves the others. */
export function setChatOpenQuestions(topicId: string, questions: readonly OpenQuestion[]): void {
  frames += 1;
  lastFrameOf.set(topicId, frames);
  dropAnswerDrafts(all.filter((q) => q.topicId === topicId && !questions.some((n) => n.id === q.id)).map((q) => q.id));
  publish([...all.filter((q) => q.topicId !== topicId), ...questions]);
}

export function loadAllOpenQuestions(): void {
  const framesAtRead = frames;
  const framedSince = (topicId: string) => (lastFrameOf.get(topicId) ?? 0) > framesAtRead;
  openQuestionApi.listAll().then((data) => {
    const read = (data?.questions ?? []).filter((q) => !framedSince(q.topicId));
    publish([...read, ...all.filter((q) => framedSince(q.topicId))]);
    // Closed while this window was not listening. Only on a real list: an
    // answer without one must not wipe what the person is writing.
    if (Array.isArray(data?.questions)) {
      const open = new Set(all.map((q) => `question:${q.id}`));
      dropAnswerDrafts(draftIds('question:').filter((id) => !open.has(id)).map((id) => id.slice('question:'.length)));
    }
  }).catch(() => { /* the socket keeps it current */ });
}

/** The current list, the snapshot the hook below renders. */
export function readAllOpenQuestions(): readonly OpenQuestion[] {
  return all;
}

export function useAllOpenQuestions(): readonly OpenQuestion[] {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    readAllOpenQuestions,
  );
}
