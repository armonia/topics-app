/**
 * A project's new chat is a real topic that follows the same rule as the
 * standalone draft (see state/draftPane.ts): left empty (no text, no
 * attachment, no message) it is archived silently when you stop looking at it,
 * touched or not. "Looked at" = its tab is the focused pane, or it is the
 * active chat of the focused project window. Same two anti-bounce guards as the
 * draft: a minimum time in front, and a deferred close.
 */
import { useEffect, useRef, type MutableRefObject } from 'react';
import { createPaneId } from '../state/pane/adapters';
import {
  forgetProjectNewChat, isProjectNewChatEmpty, projectNewChatIds, projectNewChatPath,
} from '../state/draftPane';
import { getProjectSplitMap } from '../state/projectSplitMaps';
import type { Topic } from '../types';
import { useRefMirror } from './useRefMirror';

interface Args {
  focusedPanelId: string | null;
  focusedPanelIdRef: MutableRefObject<string | null>;
  projectActiveTopics: Record<string, string | null>;
  topicsLoading: boolean;
  topicsRef: MutableRefObject<Record<string, Topic>>;
  archiveTopic: (topicId: string, archive: boolean) => Promise<boolean>;
  closeDelayMs: number;
  minLookedAtMs: number;
}

function viewedProjectNewChat(focused: string | null, active: Record<string, string | null>): string | null {
  for (const id of projectNewChatIds()) {
    const pp = projectNewChatPath(id)!;
    if (focused === id) return id;
    if (focused !== createPaneId('project', pp)) continue;
    // While the project window is split, every cell is on screen: a new chat
    // in one of them is looked at even when the focus sits in another cell.
    if (active[pp] === id || getProjectSplitMap(pp)) return id;
  }
  return null;
}

export function useProjectNewChatLifecycle(a: Args): void {
  const { focusedPanelId, focusedPanelIdRef, projectActiveTopics, topicsLoading, topicsRef, archiveTopic, closeDelayMs, minLookedAtMs } = a;
  const projectActiveTopicsRef = useRefMirror(projectActiveTopics);
  const prevViewedRef = useRef<string | null>(null);
  const lookedAtRef = useRef<Map<string, number>>(new Map());
  const pendingCloseRef = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  useEffect(() => {
    const viewed = viewedProjectNewChat(focusedPanelId, projectActiveTopics);
    const prev = prevViewedRef.current;
    prevViewedRef.current = viewed;
    if (viewed && !lookedAtRef.current.has(viewed)) lookedAtRef.current.set(viewed, Date.now());
    const pending = pendingCloseRef.current;
    if (pending && pending.id === viewed) {
      clearTimeout(pending.timer);
      pendingCloseRef.current = null;
    }
    if (!prev || prev === viewed) return;
    if (pendingCloseRef.current?.id === prev) return;
    const since = lookedAtRef.current.get(prev);
    if (since === undefined || Date.now() - since < minLookedAtMs) return;
    const timer = setTimeout(() => {
      pendingCloseRef.current = null;
      if (viewedProjectNewChat(focusedPanelIdRef.current, projectActiveTopicsRef.current) === prev) return;
      if (!isProjectNewChatEmpty(prev)) return;
      lookedAtRef.current.delete(prev);
      forgetProjectNewChat(prev);
      void archiveTopic(prev, true);
    }, closeDelayMs);
    pendingCloseRef.current = { id: prev, timer };
  }, [focusedPanelId, projectActiveTopics, archiveTopic, focusedPanelIdRef, projectActiveTopicsRef, closeDelayMs, minLookedAtMs]);
  useEffect(() => () => {
    if (pendingCloseRef.current) clearTimeout(pendingCloseRef.current.timer);
  }, []);

  // At start an empty new chat that is not in front does not come back.
  const startupSweptRef = useRef(false);
  useEffect(() => {
    if (topicsLoading || startupSweptRef.current) return;
    startupSweptRef.current = true;
    const timer = setTimeout(() => {
      const viewed = viewedProjectNewChat(focusedPanelIdRef.current, projectActiveTopicsRef.current);
      for (const id of projectNewChatIds()) {
        const t = topicsRef.current[id];
        if (!t || t.archived) { forgetProjectNewChat(id); continue; }
        if (id === viewed || !isProjectNewChatEmpty(id)) continue;
        forgetProjectNewChat(id);
        void archiveTopic(id, true);
      }
    }, 3000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot sweep at load: reads refs and the registry, not render state
  }, [topicsLoading]);
}
