/**
 * The chat panes of a project window: applying the chat-sync diff and reopening
 * a chat into a group. Extracted from `useProjectLayout`, consumed by
 * `useProjectChatSync` through it.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Pane, PaneGroup, GroupLayoutRow } from '../../../types';
import { createGroupId, createPaneId } from '../../../state/pane/adapters';
import { planPreviewChatTab } from '../../../lib/agentTabs';
import { appendColumnWidths } from '../gridWidths';
import { MAX_COLS_PER_ROW } from '../constants';
import type { ChatReconciliation } from './types';

export function useProjectChatPanes({
  setPanes, setGroups, setRows, setFocusedGroupId,
  panesRef, groupsRef, focusedGroupIdRef, pendingTargetedChatRef,
}: {
  setPanes: Dispatch<SetStateAction<Pane[]>>;
  setGroups: Dispatch<SetStateAction<PaneGroup[]>>;
  setRows: Dispatch<SetStateAction<GroupLayoutRow[]>>;
  setFocusedGroupId: Dispatch<SetStateAction<string | null>>;
  panesRef: RefObject<Pane[]>;
  groupsRef: RefObject<PaneGroup[]>;
  focusedGroupIdRef: RefObject<string | null>;
  pendingTargetedChatRef: RefObject<{ paneId: string } | null>;
}) {
  // --- applyChatReconciliation (used by useProjectChatSync in Commit 4) ---
  const applyChatReconciliation = useCallback((recon: ChatReconciliation) => {
    const { add, remove, retitle, activateInGroup } = recon;

    setPanes(prev => {
      const removed = remove.length === 0 ? prev : prev.filter(p => !remove.includes(p.id));
      const renamed =
        retitle.size === 0
          ? removed
          : removed.map(p => (retitle.has(p.id) ? { ...p, title: retitle.get(p.id)! } : p));
      if (add.length === 0) return renamed;
      const seen = new Set(renamed.map(p => p.id));
      const merged = [...renamed];
      for (const p of add) if (!seen.has(p.id)) merged.push(p);
      return merged;
    });

    if (remove.length > 0) {
      setGroups(prev =>
        prev
          .map(g => {
            const paneIds = g.paneIds.filter(id => !remove.includes(id));
            if (paneIds.length === g.paneIds.length) return g;
            // Re-point activePaneId when the removed pane was the active one
            // (archive-from-sidebar lands here). Every other close path does
            // this (handleClosePaneNow, handleAddPaneToGroup, reopenChatPane);
            // skipping it leaves the group rendering "No pane selected" and
            // the dangling id persists across reload — orphan-sync can't
            // repair it because paneIds were already filtered in this commit.
            const activePaneId =
              g.activePaneId && !paneIds.includes(g.activePaneId)
                ? paneIds[Math.min(g.paneIds.indexOf(g.activePaneId), paneIds.length - 1)]
                : g.activePaneId;
            return { ...g, paneIds, activePaneId };
          })
          .filter(g => g.paneIds.length > 0),
      );
    }

    if (activateInGroup) {
      const { groupId, paneId } = activateInGroup;
      setGroups(prev => {
        const next = prev.map(g => (g.id === groupId ? { ...g, activePaneId: paneId } : g));
        return next.some((g, i) => g !== prev[i]) ? next : prev;
      });
      // Adopt the active chat's group as focus ONLY when no valid focus is set
      // yet — otherwise this would steal focus from a restored cell (e.g. the
      // user was focused on a terminal split, not the chat) on first hydration.
      const cur = focusedGroupIdRef.current;
      const curValid = !!cur && groupsRef.current.some(g => g.id === cur);
      if (!curValid) setFocusedGroupId(groupId);
    }
  }, [focusedGroupIdRef, groupsRef, setPanes, setGroups, setFocusedGroupId]);

  // --- reopenChatPane: add stub + place in group via fallback chain ---
  // Used by `useProjectChatSync.reopenTopic` in Commit 4. Unused this commit.
  const reopenChatPane = useCallback(
    (topicId: string, title: string, targetGroupId?: string, preview?: boolean) => {
      const paneId = createPaneId('chat', topicId);
      // An explicit target group (the tab bar the user clicked "+ new chat" on).
      // Treat empty/missing/closed ids as "no target" → normal fallback chain.
      const targetGroup = targetGroupId
        ? groupsRef.current.find(g => g.id === targetGroupId)
        : undefined;

      // 1) Already exists AND already in a group? Just focus its group.
      // If it exists in `panes` but not in any group (orphan — happens when
      // chat-sync added the pane just before this call, before orphan-sync
      // could place it), fall through to step 3 and place + focus.
      const existing = panesRef.current.find(p => p.id === paneId);
      if (existing) {
        const g = groupsRef.current.find(g => g.paneIds.includes(paneId));
        // With an explicit target, a pane sitting in the wrong group must be
        // RELOCATED (covers the race where orphan-sync claimed it into a 'chat'
        // group first) — fall through to the targeted-placement block below.
        if (g && !(targetGroup && g.id !== targetGroup.id)) {
          setFocusedGroupId(g.id);
          // Already the one in front: nothing is activated twice (a link asks again until the start settles).
          setGroups(prev => prev.some(gg => gg.id === g.id && gg.activePaneId === paneId)
            ? prev
            : prev.map(gg => (gg.id === g.id ? { ...gg, activePaneId: paneId } : gg)),
          );
          return;
        }
        // Orphan or needs relocation — fall through (skip step 2 add).
      }

      // 2) Add the pane stub (skip if it already exists as orphan).
      if (!existing) {
        const newPane: Pane = {
          id: paneId,
          type: 'chat',
          topicId,
          title,
          preview: !!preview && !targetGroupId,
        };
        setPanes(prev => (prev.some(p => p.id === paneId) ? prev : [...prev, newPane]));
      }

      // 2b) Explicit target group: place (or relocate) the chat there,
      // regardless of the group's type — this is what lets a chat live in the
      // same tab bar as terminals. Remove the pane from any other group first.
      if (targetGroup) {
        // Tell orphan-sync to leave this pane alone for the current render
        // burst so type-affinity can't claim it into a 'chat' group; relocation
        // below is the correctness guarantee, this just avoids a 1-frame flash.
        pendingTargetedChatRef.current = { paneId };
        setGroups(prev => {
          const next = prev
            .map(g => {
              if (g.id === targetGroup.id) {
                return {
                  ...g,
                  paneIds: g.paneIds.includes(paneId) ? g.paneIds : [...g.paneIds, paneId],
                  activePaneId: paneId,
                };
              }
              if (g.paneIds.includes(paneId)) {
                const filtered = g.paneIds.filter(id => id !== paneId);
                return {
                  ...g,
                  paneIds: filtered,
                  activePaneId:
                    g.activePaneId === paneId ? filtered[0] || g.activePaneId : g.activePaneId,
                };
              }
              return g;
            })
            .filter(g => g.paneIds.length > 0);
          return next;
        });
        setFocusedGroupId(targetGroup.id);
        // Clear after the synchronous re-render burst (relocation has landed).
        setTimeout(() => {
          if (pendingTargetedChatRef.current?.paneId === paneId) {
            pendingTargetedChatRef.current = null;
          }
        }, 0);
        return;
      }

      // 3) Place in a chat group via fallback chain.
      const curGroups = groupsRef.current;
      const curFocusedId = focusedGroupIdRef.current;
      const focusedGroup = curFocusedId ? curGroups.find(g => g.id === curFocusedId) : null;

      // Preview open: the chat takes the place of the group's provisional
      // chat tab instead of adding one. The replaced chat is only taken off
      // the bar: its topic stays open in the sidebar, nothing is archived.
      const previewGroup = preview && !existing
        ? ((focusedGroup && focusedGroup.type === 'chat') ? focusedGroup : curGroups.find(g => g.type === 'chat'))
        : undefined;
      if (previewGroup) {
        const plan = planPreviewChatTab(previewGroup, panesRef.current, paneId);
        if (plan.kind === 'replace-preview') {
          setPanes(prev => prev.filter(p => p.id !== plan.replacedPaneId));
        }
        setGroups(prev =>
          prev.map(g => (g.id === previewGroup.id ? { ...g, paneIds: plan.paneIds, activePaneId: paneId } : g)),
        );
        setFocusedGroupId(previewGroup.id);
        return;
      }

      if (focusedGroup && focusedGroup.type === 'chat') {
        setGroups(prev =>
          prev.map(g =>
            g.id === focusedGroup.id
              ? {
                  ...g,
                  paneIds: g.paneIds.includes(paneId) ? g.paneIds : [...g.paneIds, paneId],
                  activePaneId: paneId,
                }
              : g,
          ),
        );
        setFocusedGroupId(focusedGroup.id);
        return;
      }

      const firstChatGroup = curGroups.find(g => g.type === 'chat');
      if (firstChatGroup) {
        setGroups(prev =>
          prev.map(g =>
            g.id === firstChatGroup.id
              ? {
                  ...g,
                  paneIds: g.paneIds.includes(paneId) ? g.paneIds : [...g.paneIds, paneId],
                  activePaneId: paneId,
                }
              : g,
          ),
        );
        setFocusedGroupId(firstChatGroup.id);
        return;
      }

      // No chat group exists — create one and add it to the first row
      // (or create a fresh row if rows is empty).
      const newGroupId = createGroupId();
      const newGroup: PaneGroup = {
        id: newGroupId,
        paneIds: [paneId],
        activePaneId: paneId,
        type: 'chat',
      };
      // As the window mounts there is no group yet, and the orphan sync of this
      // same commit places every restored chat in one: a second group would
      // lose to it as a duplicate, and leave another chat in front.
      setGroups(prev => prev.some(g => g.paneIds.includes(paneId))
        ? prev.map(g => (g.paneIds.includes(paneId) ? { ...g, activePaneId: paneId } : g))
        : [...prev, newGroup]);
      setRows(prev => {
        if (prev.length === 0) {
          return [{ groupIds: [newGroupId], widths: [1] }];
        }
        const firstRow = prev[0];
        // Respect MAX_COLS_PER_ROW (handleSplitGroup enforces it; this
        // fallback must not bypass it) — overflow into a fresh row.
        if (firstRow.groupIds.length >= MAX_COLS_PER_ROW) {
          return [...prev, { groupIds: [newGroupId], widths: [1] }];
        }
        const all = [...firstRow.groupIds, newGroupId];
        return [
          // Keep the first row's existing columns in proportion; the reopened
          // chat takes a fair share (was `1/n` — reset the row on reopen).
          { groupIds: all, widths: appendColumnWidths(firstRow.widths, 1) },
          ...prev.slice(1),
        ];
      });
      setFocusedGroupId(newGroupId);
    },
    [groupsRef, focusedGroupIdRef, panesRef, pendingTargetedChatRef, setPanes, setGroups, setRows, setFocusedGroupId],
  );

  return { applyChatReconciliation, reopenChatPane };
}
