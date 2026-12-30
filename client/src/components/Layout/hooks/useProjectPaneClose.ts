/**
 * The ways a tab leaves a project window: close (deferred, immediate, undoable),
 * replacement by another pane, and handing a browser page back. Extracted from
 * `useProjectLayout`, which owns the state these write to.
 */
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Pane, PaneGroup, GroupLayoutRow, Topic } from '../../../types';
import {
  getTerminalSessionFromPaneId,
  getBrowserContextFromPaneId,
  captureClosedTab,
  reopenClosedTab,
  scheduleTerminalCleanup,
  closedTerminalCleanup,
  addTerminalTombstone,
  addBrowserTombstone,
  addViewTombstone,
  clearBrowserTombstone,
  clearViewTombstone,
  viewTombstoneSubject,
} from '../../../state/pane/adapters';
import type { ClosedTabRecord } from '../../../state/pane/adapters/hooks/useClosedTabs';
import { replacePaneInGroup } from '../../../lib/previewTabs';
import { pushUndo } from '../../../contexts/UndoContext';
import { rememberedAgentType, rememberedTerminal } from '../../../state/pane/adapters/terminalMemory';
import { enqueuePendingAction, tickPendingAction, cancelPendingAction } from '../../../contexts/PendingActionContext';
import { splitColumnWidths } from '../gridWidths';
import { addGroupToColumnStack, allGroupIdsInRows, locateGroup } from '../groupLayoutStacks';
import { clearBrowserSpawner } from '../../../state/browserSpawner';
import { isTauri } from '../../../lib/shell';
import { tauriInvoke } from '../../../lib/shell/tauri';
import { closeNativeView } from '../../../lib/shell/nativeBrowserViews';
import { detachPaneFromGroups, fallbackFocusedGroupId, paneTypeToGroupType } from './groupOps';
import { reconcileRowsWithGroups } from './rowLayoutReconcile';
import { dismissSubAgent } from '../../../state/endedSubAgents';
import type { useT } from '../../../hooks/useT';
import { apiFetch } from '../../../lib/shell/net';
import { isProjectSingletonPaneType } from '../../../state/pane/adapters/paneConfig';

export function useProjectPaneClose({
  projectPath, topics, panes, groups, frontOnlyOnTop, pushClosedTab, removeClosedTab, tr,
  setPanes, setGroups, setRows, setRowHeights, setFocusedGroupId,
  panesRef, groupsRef, rowsRef, rowHeightsRef, focusedGroupIdRef, handleClosePaneRef,
}: {
  projectPath: string;
  topics: Record<string, Topic>;
  panes: Pane[];
  groups: PaneGroup[];
  frontOnlyOnTop: boolean;
  pushClosedTab: (record: ClosedTabRecord) => void;
  removeClosedTab: (paneId: string) => void;
  tr: ReturnType<typeof useT>;
  setPanes: Dispatch<SetStateAction<Pane[]>>;
  setGroups: Dispatch<SetStateAction<PaneGroup[]>>;
  setRows: Dispatch<SetStateAction<GroupLayoutRow[]>>;
  setRowHeights: Dispatch<SetStateAction<number[]>>;
  setFocusedGroupId: Dispatch<SetStateAction<string | null>>;
  panesRef: RefObject<Pane[]>;
  groupsRef: RefObject<PaneGroup[]>;
  rowsRef: RefObject<GroupLayoutRow[]>;
  rowHeightsRef: RefObject<number[]>;
  focusedGroupIdRef: RefObject<string | null>;
  handleClosePaneRef: RefObject<((groupId: string, paneId: string) => void) | null>;
}) {
  /** Takes a pane out of its group, its row and the focus. */
  const dropPane = useCallback((groupId: string, paneId: string) => {
      setPanes(prev => prev.filter(p => p.id !== paneId));

      setGroups(prev => detachPaneFromGroups(prev, groupId, paneId));
      // ONE change for one close. A group the close dissolves used to leave the
      // grid in the commit AFTER (the rows-sync effect), and a focus on it moved
      // in that same second pass: the layout committed twice for one gesture.
      // The same pure rules, applied here to the groups this close produces,
      // land in the close's own batch; the effects then find nothing to do.
      // The groups are read from the ref, not from this closure: a countdown
      // close runs this callback as it was captured 3 s earlier, and a group
      // made in the meantime (a split during the countdown) is not in the
      // closure's `groups`. Rows reconciled against those would drop it from
      // the grid and move the focus off it.
      const nextGroups = detachPaneFromGroups(groupsRef.current, groupId, paneId);
      const nextRows = reconcileRowsWithGroups(rowsRef.current, rowHeightsRef.current, nextGroups);
      if (nextRows) {
        setRows(nextRows.rows);
        if (nextRows.rowHeights) setRowHeights(nextRows.rowHeights);
      }
      const nextFocus = fallbackFocusedGroupId(focusedGroupIdRef.current, nextGroups);
      if (nextFocus !== focusedGroupIdRef.current) setFocusedGroupId(nextFocus);
  }, [groupsRef, rowsRef, rowHeightsRef, focusedGroupIdRef, setPanes, setGroups, setRows, setRowHeights, setFocusedGroupId]);

  /**
   * A new tab becomes `next` in its own place, or leaves (NEWTAB-ARC-05). A
   * file or a view already open is shown instead of doubled. A chat or a
   * terminal was born for this tab: the syncs that adopt every new topic and
   * session of the project may have given it a tab at the end already, and
   * that one goes, not this place.
   */
  const replacePane = useCallback((paneId: string, next: Pane | null) => {
    const group = groupsRef.current.find(g => g.paneIds.includes(paneId));
    if (!group) return;
    const born = next?.type === 'chat' || next?.type === 'terminal';
    const open = next && !born && panesRef.current.find(p => p.id === next.id
      || (next.type === 'file' && p.type === 'file' && p.filePath === next.filePath && !p.diff));
    if (!next || open) {
      dropPane(group.id, paneId);
      const home = open && groupsRef.current.find(g => g.paneIds.includes(open.id));
      if (open && home) {
        setGroups(prev => prev.map(g => (g.id === home.id ? { ...g, activePaneId: open.id } : g)));
        setFocusedGroupId(home.id);
      }
      return;
    }
    if (isProjectSingletonPaneType(next.type)) clearViewTombstone(projectPath, next.type);
    setPanes(prev => prev
      .filter(p => p.id !== next.id)
      .map(p => (p.id === paneId ? { ...next, stableKey: p.stableKey ?? p.id } : p)));
    setGroups(prev => prev
      .map(g => (g.paneIds.includes(next.id) ? detachPaneFromGroups([g], g.id, next.id)[0] : g))
      .filter((g): g is PaneGroup => !!g)
      .map(g => (g.id === group.id
        ? {
            ...g,
            type: g.paneIds.length === 1 ? paneTypeToGroupType(next.type) : g.type,
            paneIds: replacePaneInGroup(g.paneIds, paneId, next.id),
            activePaneId: next.id,
          }
        : g)));
    setFocusedGroupId(group.id);
  }, [dropPane, projectPath, panesRef, groupsRef, setPanes, setGroups, setFocusedGroupId]);

  // Inner workhorse — performs the actual close (state mutations + undo
  // record). Called either directly (from `handleClosePaneImmediate`, the
  // bypass path used by right-click "Close now") or by the deferred path
  // after the 3 s pending-action countdown elapses without cancellation.
  const handleClosePaneNow = useCallback(
    (groupId: string, paneId: string) => {
      // Defuse any deferred close still counting down for this pane —
      // "Close now" during the 3s window would otherwise close immediately
      // AND re-fire at T+3s via the enqueue-time commit closure, whose stale
      // captured state re-runs the whole close against a different layout.
      cancelPendingAction(`close-tab:${paneId}`);
      // From the refs, like the rows below: a countdown close runs the callback
      // captured 3 s earlier, and a reorder in between left the closure's
      // `groupIndex` stale - ⌘Z then put the tab back in the wrong slot.
      const pane = panesRef.current.find(p => p.id === paneId);
      const group = groupsRef.current.find(g => g.id === groupId);
      const groupIndex = group ? group.paneIds.indexOf(paneId) : 0;

      if (pane) {
        // The session's own folder and conversation, from the roster: the
        // project root and a bare type recreated it as an empty shell or an
        // empty `claude` in the wrong folder once its PTY was retired.
        const known = pane.type === 'terminal' ? rememberedTerminal(getTerminalSessionFromPaneId(paneId)) : undefined;
        const record = captureClosedTab(pane, groupId, groupIndex, 'project', {
          projectPath,
          terminal:
            pane.type === 'terminal'
              ? {
                  sessionType: pane.terminalType || rememberedAgentType(known) || 'shell',
                  cwd: known?.cwd || projectPath,
                  name: pane.title || known?.name || 'Terminal',
                  skipPermissions: true,
                  ...(known?.claudeSessionId ? { claudeSessionId: known.claudeSessionId } : {}),
                }
              : undefined,
        });

        // A SINGLETON VIEW closes with a tombstone, like the other two kinds.
        // Not "just in case": the persisted `nonChatPanes` snapshot outlives a
        // close committed at unload, and the project hydrate is a UNION - so
        // without this the board tab came back on the next reload (30/08).
        if (pane.type !== 'chat' && pane.type !== 'terminal' && pane.type !== 'browser') {
          addViewTombstone(projectPath, viewTombstoneSubject(pane));
        }

        if (pane.type === 'terminal') {
          const sessionId = getTerminalSessionFromPaneId(paneId);
          if (sessionId) {
            // The user closed this session's tab: a chat's sub-agent leaves
            // the chat's strip now, not when the cleanup below retires it
            // (see state/endedSubAgents.ts).
            dismissSubAgent(sessionId);
            // Tombstone the session id IMMEDIATELY (persisted in
            // localStorage). The mount-time terminal-sync effect skips
            // tombstoned ids, so a reload before the cleanup timer fires
            // can no longer resurrect this terminal as a phantom pane.
            addTerminalTombstone(sessionId);
            scheduleTerminalCleanup(record.id, 60_000, closedTerminalCleanup(sessionId));
          }
        } else if (pane.type === 'browser') {
          // Tear down the server-side Playwright context that backs this
          // pane. Without this, the BrowserService context survives the
          // close and `browser-state-store` keeps its on-disk partition.
          // Net effect: a subsequent mount of `<RemoteBrowserPanel
          // contextId={projectPath} />` (e.g. the user re-opens the
          // project on next load, or the WS browser:navigate listener in
          // this hook fires again) calls `useNativeBrowser.create`, finds
          // the persisted context, and the closed tab "comes back" —
          // exactly the bug the top-level path at
          // `usePaneLifecycle.handleClosePane:60-79` fixes for the
          // StandaloneChatGroup case. Mirror that fix here. The contextId
          // in a project window is always the projectPath (see
          // `RemoteBrowserPanel contextId={projectPath}` in
          // ProjectWindow.tsx). No tombstone is needed because the pane
          // is only re-created via an explicit user action or a new
          // server-driven `browser:navigate` broadcast.
          //
          // Each browser pane now owns the contextId encoded in its pane id
          // (term-<id> / topic.id / uuid) — no longer a single projectPath shared
          // across the project (that never matched the agent's contextId and its
          // slashes broke the cdp-target route). So tear down THIS pane's own
          // context on a real close.
          const browserContext = getBrowserContextFromPaneId(paneId);
          if (browserContext) {
            // Tombstone the context id IMMEDIATELY (localStorage, survives
            // reload). The `panes` useState seed on the next mount skips
            // tombstoned browser panes — so a reload before the persistence
            // effect has re-run (e.g. the close committed at unload via
            // flushPendingActions, where React never re-renders) can no longer
            // resurrect this browser as a phantom tab from the stale
            // `nonChatPanes` snapshot. Mirrors addTerminalTombstone above; the
            // earlier "no tombstone needed" assumption was the resurrection bug.
            addBrowserTombstone(browserContext);
            // Unregister the native CDP target (clears isNativeBound + agent caches).
            // useNativeBrowser intentionally no longer does this on React unmount
            // (that emptied the registry during remounts → phantom); a real close
            // is the right moment to drop it.
            apiFetch(`/api/browsers/${encodeURIComponent(browserContext)}/cdp-target`, { method: 'DELETE', keepalive: true }).catch(() => {});
            // Tear down any server-side Playwright context that backed this pane.
            apiFetch(`/api/browsers/${encodeURIComponent(browserContext)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
            // Drop the spawner relationship so the "opened a browser" tab cue clears.
            clearBrowserSpawner(browserContext);
            // And the NATIVE webview: it is closed here, without waiting for React
            // to unmount the pane. The comment above already describes the case
            // ("the close committed at unload via flushPendingActions, where
            // React never re-renders"), but the consequence had been seen only for
            // the tombstone: in that same scenario the cleanup of useTauriBrowser,
            // the ONLY place that calls `browser_close`, does not run either. The
            // pane never remounts (it is closed, with its tombstone) and native
            // webviews survive a project reload, so that page stays painted over
            // the interface until the app is restarted.
            if (isTauri) void closeNativeView(browserContext, tauriInvoke).catch(() => {});
          }
        }

        pushClosedTab(record);

        // 2-state model: closing a project chat sub-tab archives the topic
        // (closed ⟺ archived). Emitted as a window event because archiveTopic
        // isn't available here (TopicsContext deliberately omits actions);
        // the App-level listener in usePanelLifecycle runs it. Mirrors the
        // existing 'reopen-closed-tab' window-event pattern. Fires at commit
        // (this fn runs after the 3s countdown / on immediate close), so a
        // cancelled close never archives.
        if (pane.type === 'chat' && pane.topicId) {
          window.dispatchEvent(new CustomEvent('topic-archive-on-close', { detail: { topicId: pane.topicId } }));
        }

        const capturedRecord = record;
        // Where the closed pane's GROUP sat in the grid at close time — lets
        // undo recreate a dissolved split cell at its old location instead of
        // dumping the restored tab into the arbitrary first group.
        const capturedLocation = locateGroup(rowsRef.current, groupId);
        pushUndo({
          description: tr('editor.tab.close', { name: pane.title || pane.type }),
          undo: async () => {
            const restored = await reopenClosedTab(capturedRecord);
            // Undo of a browser close retracts its tombstone so a later reload
            // doesn't re-close it via the seed filter (mirrors reopenClosedTab's
            // clearTerminalTombstone for terminals).
            if (restored.type === 'browser') {
              const ctx = getBrowserContextFromPaneId(restored.id);
              if (ctx) clearBrowserTombstone(ctx);
            }
            // Id-dedup guard (same pattern as reopenChatPane /
            // handleAddPaneToGroup): the pane may have been reopened via the
            // sidebar between close and ⌘Z — re-adding would duplicate the
            // id in panes[] and group.paneIds (React key collision).
            setPanes(prev => (prev.some(p => p.id === restored.id) ? prev : [...prev, restored]));
            setGroups(prev => {
              if (prev.some(g => g.paneIds.includes(restored.id))) return prev;
              const target = prev.find(g => g.id === capturedRecord.groupId);
              if (target) {
                const idx = Math.min(capturedRecord.groupIndex, target.paneIds.length);
                const newIds = [...target.paneIds];
                newIds.splice(idx, 0, restored.id);
                return prev.map(g =>
                  g.id === target.id ? { ...g, paneIds: newIds, activePaneId: restored.id } : g,
                );
              }
              // The group dissolved (the restored pane was its last tab):
              // recreate it under its ORIGINAL id — the setRows below re-seats
              // it at the captured grid location, so ⌘Z restores the split
              // cell instead of splicing the tab into `prev[0]`.
              return [...prev, {
                id: capturedRecord.groupId,
                paneIds: [restored.id],
                activePaneId: restored.id,
                type: paneTypeToGroupType(restored.type),
              }];
            });
            setRows(prev => {
              const gid = capturedRecord.groupId;
              if (allGroupIdsInRows(prev).includes(gid)) return prev; // still placed
              if (!capturedLocation) return prev; // unknown location — sync effect appends
              // Stacked member whose host primary survives → back into that stack.
              if (!capturedLocation.isPrimary && capturedLocation.primaryId !== gid && locateGroup(prev, capturedLocation.primaryId)) {
                return addGroupToColumnStack(prev, capturedLocation.primaryId, gid, 'bottom');
              }
              if (prev.length === 0) return [{ groupIds: [gid], widths: [1] }];
              const rowIdx = Math.min(capturedLocation.rowIdx, prev.length - 1);
              return prev.map((row, i) => {
                if (i !== rowIdx) return row;
                const insertAt = Math.min(capturedLocation.colIdx, row.groupIds.length);
                const donorIdx = Math.max(0, Math.min(insertAt, row.widths.length - 1));
                const groupIds = [...row.groupIds];
                groupIds.splice(insertAt, 0, gid);
                return { ...row, groupIds, widths: splitColumnWidths(row.widths, donorIdx, insertAt) };
              });
            });
            removeClosedTab(capturedRecord.id);
            // Undo of a chat close also restores open == non-archived.
            if (capturedRecord.pane.type === 'chat' && capturedRecord.pane.topicId) {
              window.dispatchEvent(new CustomEvent('topic-unarchive-on-open', { detail: { topicId: capturedRecord.pane.topicId } }));
            }
          },
          // Through the ref: this callback is memoized on stable deps, so the
          // `handleClosePane` in its closure is the one from an early render,
          // whose `panes` miss any tab opened since - redo would find no pane.
          redo: () => {
            handleClosePaneRef.current?.(capturedRecord.groupId, capturedRecord.pane.id);
          },
        });
      }

      dropPane(groupId, paneId);
    },
    [dropPane, projectPath, pushClosedTab, removeClosedTab, tr, panesRef, groupsRef, rowsRef, setPanes, setGroups, setRows, handleClosePaneRef],
  );

  // RECLAIM: hand a browser pane back to the topic window.
  // Not a close: no undo record, no tombstone, no context teardown.
  // The page keeps living, it just stops being drawn here.
  const reclaimBrowserPane = useCallback((paneId: string): boolean => {
    let found = false;
    setPanes(prev => {
      found = prev.some(p => p.id === paneId);
      return found ? prev.filter(p => p.id !== paneId) : prev;
    });
    setGroups(prev => prev
      .map(g => (g.paneIds.includes(paneId)
        ? { ...g, paneIds: g.paneIds.filter(id => id !== paneId) }
        : g))
      .filter(g => g.paneIds.length > 0));
    return found;
  }, [setPanes, setGroups]);

  // pending forever — icon flips to the check, the L→R bar paints, but
  // the commit setTimeout is never scheduled and the pane never actually
  // closes. Right-click "Close now" calls `handleClosePaneNow` directly.
  const handleClosePane = useCallback(
    (groupId: string, paneId: string) => {
      const pane = panes.find(p => p.id === paneId);
      if (!pane) return;
      const key = `close-tab:${paneId}`;
      // Resolve the accent color the progress overlay should tint with.
      // Chat panes have a per-topic color (matches the chat list dot);
      // terminal / browser / file panes have no per-pane color, so we
      // fall through to undefined and the overlay uses `currentColor` at
      // 14% opacity (still visible because the tab text colour contrasts
      // the tab background). Mirrors what handleClosePanelDeferred at
      // App.tsx already does for top-level chat tabs — without this,
      // terminal/browser closes in the project window painted with the
      // generic colour and looked "less animated" than chat closes,
      // which the user reported as shell tabs not animating.
      const topic = pane.topicId ? topics[pane.topicId] : undefined;
      const color = pane.color || topic?.color;

      // Pre-shift the group's active pane to the tab that handleClosePaneNow
      // will pick on commit (line 829: same-index, clamped to last remaining).
      // Lets the user see the destination while the 3s progress runs. Skip
      // when this isn't the active pane of its group (closing a background
      // tab must not steal focus), and when the pane is the window's title:
      // moving the front would take the countdown off screen with it.
      const targetGroup = groups.find(g => g.id === groupId);
      const isTitle = frontOnlyOnTop && groups.length === 1;
      let activeBeforeClose: string | null = null;
      if (targetGroup && targetGroup.activePaneId === paneId && !isTitle) {
        const remaining = targetGroup.paneIds.filter(id => id !== paneId);
        if (remaining.length > 0) {
          const idx = targetGroup.paneIds.indexOf(paneId);
          const nextActive = remaining[Math.min(idx, remaining.length - 1)];
          activeBeforeClose = paneId;
          setGroups(prev =>
            prev.map(g => (g.id === groupId ? { ...g, activePaneId: nextActive } : g)),
          );
        }
      }

      enqueuePendingAction({
        key,
        kind: 'close-tab',
        label: pane.title || pane.type,
        ...(color ? { color } : {}),
        commit: () => handleClosePaneNow(groupId, paneId),
        // Restore active pane if the user cancels before the countdown ends.
        // Only when we actually shifted, otherwise this becomes a spurious
        // refocus that fights other user navigation during the 3 s window.
        onCancel: activeBeforeClose
          ? () => {
              setGroups(prev =>
                prev.map(g =>
                  g.id === groupId && g.paneIds.includes(activeBeforeClose!)
                    ? { ...g, activePaneId: activeBeforeClose! }
                    : g,
                ),
              );
            }
          : undefined,
      });
      tickPendingAction(key);
    },
    [panes, topics, handleClosePaneNow, groups, frontOnlyOnTop, setGroups],
  );

  return { replacePane, handleClosePaneNow, reclaimBrowserPane, handleClosePane };
}
