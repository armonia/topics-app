/**
 * The board's live wire: per-turn usage and «waits for you» overlays, the
 * re-reads that `task:*` / `board:*` frames ask for, and the wake-up refresh.
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { WSMessage } from '../../types';
import { boardApi, type BoardTask, type BoardSettings } from '../../lib/board';
import type { LiveUsage } from './constants';

export function useBoardLiveEvents({
  onMessage, projectId, hasProject, refetch, mode, flashCreated, mergedChildren, setSettings, setDispatchOn,
}: {
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  projectId: string;
  hasProject: boolean;
  refetch: () => void;
  mode: 'project' | 'all';
  flashCreated: (taskId: string) => void;
  mergedChildren: ReadonlySet<string>;
  setSettings: Dispatch<SetStateAction<BoardSettings | null>>;
  setDispatchOn: Dispatch<SetStateAction<boolean | null>>;
}) {
  // Live per-turn usage (model · execution-time · tokens) keyed by task id,
  // fed by `task:usage-live` and dropped when the turn ends. Drives the ticking
  // chip on working cards; the persisted agent_ms/agent_tokens take over after.
  const [liveUsage, setLiveUsage] = useState<Map<string, LiveUsage>>(new Map());
  // "This task is waiting for YOU", while the turn is still alive: a question or
  // permission panel opened mid-turn. Transient like liveUsage, and for one more
  // reason: the wait lives in the server's in-memory maps, and after a server
  // restart it no longer exists. Persisting it in dispatch_state would let it
  // outlive what holds it up, and that has already cost a frozen task.
  const [awaitingHuman, setAwaitingHuman] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!onMessage) return;
    return onMessage((msg) => {
      const m = msg as { type?: string; projectId?: string; settings?: BoardSettings; autoDispatch?: boolean; task?: BoardTask; dispatchModel?: string;
        taskId?: string; turnStartedAt?: number; baseMs?: number; liveTokens?: number; model?: string | null;
        triage?: boolean; held?: boolean; waiting?: boolean; ended?: boolean;
        lastTool?: LiveUsage['lastTool']; retry?: LiveUsage['retry'] };
      // The rows of a `task:*` frame are written by the feed (`useBoardFeed`,
      // `useGlobalBoard`): nothing is read here.
      if (m.type === 'task:created' || m.type === 'task:updated' || m.type === 'task:deleted') {
        // The flash is the "a task was born" signal, and it has no privileged
        // author: remote creations (agent, MCP, another device) pass through
        // here too, and they are exactly the ones that would otherwise appear
        // in silence. The echo of our own POST comes back here and is harmless.
        if (m.type === 'task:created' && typeof m.task?.id === 'string'
          && (mode === 'all' || m.projectId === undefined || m.projectId === projectId || mergedChildren.has(m.projectId))) {
          flashCreated(m.task.id);
        }
        // A turn that ended (or a task that left 'working') drops its live chip;
        // the refetched task then carries the final agent_ms/agent_tokens.
        if (m.task && m.task.dispatchState !== 'working') {
          setLiveUsage((prev) => { if (!prev.has(m.task!.id)) return prev; const n = new Map(prev); n.delete(m.task!.id); return n; });
        }
      }
      // Live per-turn preview from the dispatcher: model + tokens-so-far +
      // execution-time-so-far, ticked on the card while the agent works.
      if (m.type === 'task:usage-live' && typeof m.taskId === 'string'
        && (mode === 'all' || m.projectId === undefined || m.projectId === projectId || mergedChildren.has(m.projectId))) {
        setLiveUsage((prev) => {
          const n = new Map(prev);
          // "The turn ended": drop the chip NOW. Waiting for a `task:updated`
          // whose chip is not `working` let the stopwatch run over a dead turn
          // the dispatcher retries, because on that branch the chip never
          // changes.
          if (m.ended === true) { if (!n.has(m.taskId!)) return prev; n.delete(m.taskId!); return n; }
          n.set(m.taskId!, {
            turnStartedAt: m.turnStartedAt ?? Date.now(), baseMs: m.baseMs ?? 0, liveTokens: m.liveTokens ?? 0,
            model: m.model ?? null, held: m.held === true, triage: m.triage === true,
            lastTool: m.lastTool ?? null, retry: m.retry ?? null,
          });
          return n;
        });
      }
      if (m.type === 'task:awaiting-human' && typeof m.taskId === 'string'
        && (mode === 'all' || m.projectId === undefined || m.projectId === projectId || mergedChildren.has(m.projectId))) {
        setAwaitingHuman((prev) => {
          const has = prev.has(m.taskId!);
          if (m.waiting === has) return prev; // no change: no re-render
          const n = new Set(prev);
          if (m.waiting) n.add(m.taskId!); else n.delete(m.taskId!);
          return n;
        });
      }
      if (m.type === 'board:settings' && m.projectId === projectId && m.settings) setSettings(m.settings);
      // A global default was written: this board may inherit it, so re-read.
      if (m.type === 'board:global-cap' && m.dispatchModel !== undefined) {
        if (hasProject) void boardApi.getSettings(projectId).then(setSettings).catch(() => {});
        refetch();
      }
      // Merging / splitting project boards changes which ones this board reads: a
      // project row update (the only frame it travels in) re-reads a single-project board.
      if (m.type === 'project:updated' && mode !== 'all') refetch();
      // Global switch flipped anywhere (any board, any client) → this pill too.
      // And the CARDS too: since each one carries the reason it is stopped
      // (`queueReason`, resolved by the server), the switch is an ingredient of
      // that sentence. Without the refetch the cards would stay at "stopped ·
      // dispatch off" after you turned it back on: no task row changed, so no
      // `task:updated` arrives to correct them, and the board would tell a lie
      // exactly when you look at it to see the effect.
      if (m.type === 'board:dispatch' && typeof m.autoDispatch === 'boolean') {
        setDispatchOn(m.autoDispatch);
        refetch();
      }
    });
  }, [onMessage, projectId, hasProject, refetch, mode, flashCreated, mergedChildren, setSettings, setDispatchOn]);

  // Wake-up refresh: a window coming back from sleep/background has yesterday's
  // board (WS events happened while it slept) — and the live elapsed-time
  // Ticker recomputes from Date.now(), so a stale 'working' card reads hours of
  // agent work that never happened. Any return to visibility refetches.
  useEffect(() => {
    const onWake = () => { if (document.visibilityState === 'visible') refetch(); };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [refetch]);

  return { liveUsage, awaitingHuman };
}
