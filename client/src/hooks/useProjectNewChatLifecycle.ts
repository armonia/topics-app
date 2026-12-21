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

/** Every project new chat on screen: with the project window split, all its cells count. */
function viewedProjectNewChats(focused: string | null, active: Record<string, string | null>): Set<string> {
  const out = new Set<string>();
  for (const id of projectNewChatIds()) {
    const pp = projectNewChatPath(id)!;
    if (focused === id) { out.add(id); continue; }
    if (focused !== createPaneId('project', pp)) continue;
    // While the project window is split, every cell is on screen: a new chat
    // in one of them is looked at even when the focus sits in another cell.
    if (active[pp] === id || getProjectSplitMap(pp)) out.add(id);
  }
  return out;
}

export function useProjectNewChatLifecycle(a: Args): void {
  const { focusedPanelId, focusedPanelIdRef, projectActiveTopics, topicsLoading, topicsRef, archiveTopic, closeDelayMs, minLookedAtMs } = a;
  const projectActiveTopicsRef = useRefMirror(projectActiveTopics);
  const prevViewedRef = useRef<Set<string>>(new Set());
  const lookedAtRef = useRef<Map<string, number>>(new Map());
  const pendingCloseRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => {
    const viewed = viewedProjectNewChats(focusedPanelId, projectActiveTopics);
    const prev = prevViewedRef.current;
    prevViewedRef.current = viewed;
    for (const id of viewed) {
      if (!lookedAtRef.current.has(id)) lookedAtRef.current.set(id, Date.now());
      const t = pendingCloseRef.current.get(id);
      if (t) { clearTimeout(t); pendingCloseRef.current.delete(id); }
    }
    for (const id of prev) {
      if (viewed.has(id) || pendingCloseRef.current.has(id)) continue;
      const since = lookedAtRef.current.get(id);
      if (since === undefined || Date.now() - since < minLookedAtMs) continue;
      const timer = setTimeout(() => {
        pendingCloseRef.current.delete(id);
        if (viewedProjectNewChats(focusedPanelIdRef.current, projectActiveTopicsRef.current).has(id)) return;
        if (!isProjectNewChatEmpty(id)) return;
        lookedAtRef.current.delete(id);
        forgetProjectNewChat(id);
        void archiveTopic(id, true);
      }, closeDelayMs);
      pendingCloseRef.current.set(id, timer);
    }
  }, [focusedPanelId, projectActiveTopics, archiveTopic, focusedPanelIdRef, projectActiveTopicsRef, closeDelayMs, minLookedAtMs]);
  useEffect(() => () => {
    for (const t of pendingCloseRef.current.values()) clearTimeout(t);
  }, []);

  // At start an empty new chat that is not in front does not come back.
  const startupSweptRef = useRef(false);
  useEffect(() => {
    if (topicsLoading || startupSweptRef.current) return;
    startupSweptRef.current = true;
    const timer = setTimeout(() => {
      const viewed = viewedProjectNewChats(focusedPanelIdRef.current, projectActiveTopicsRef.current);
      for (const id of projectNewChatIds()) {
        const t = topicsRef.current[id];
        if (!t || t.archived) { forgetProjectNewChat(id); continue; }
        if (viewed.has(id) || !isProjectNewChatEmpty(id)) continue;
        forgetProjectNewChat(id);
        void archiveTopic(id, true);
      }
    }, 3000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot sweep at load: reads refs and the registry, not render state
  }, [topicsLoading]);
}
