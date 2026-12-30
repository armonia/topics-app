/**
 * What keeps the task drawer on the right task: the deep-link promotion, the
 * lookup of a task the feed does not hold, and the `/task/<id>` URL (with
 * Back/forward). The selection itself lives in `useTaskDeepLink`.
 */
import { useCallback, useEffect, useRef } from 'react';
import { boardApi, type BoardTask } from '../../lib/board';
import { currentTaskTarget, reflectTaskOpen, reflectTaskClose, reflectTaskFocus, subscribePopstateTask } from '../../lib/openTaskLink';
import { DEAD_TAB_MESSAGE } from '../../lib/tabLink';
import { usePaneStore } from '../../state/pane/store';
import { parseUtilityPanelType } from '../Layout/UtilityPanel';
import type { useToast } from '../Shared/Toast';
import type { useTaskDeepLink } from './useTaskDeepLink';
import { GLOBAL_BOARD } from '../../state/boardDrawer';
import { useBoardDrawerPlace } from './useBoardDrawerPlace';

type DeepLink = ReturnType<typeof useTaskDeepLink>;

export function useBoardDrawerSync({
  global, projectPath, tasks, selected, selectedId, setSelectedId, pendingSelect, setPendingSelect, promote, setOutsider, toast,
}: {
  global: boolean;
  projectPath?: string;
  tasks: readonly BoardTask[];
  selected: BoardTask | null;
  selectedId: DeepLink['selectedId'];
  setSelectedId: DeepLink['setSelectedId'];
  pendingSelect: DeepLink['pendingSelect'];
  setPendingSelect: DeepLink['setPendingSelect'];
  promote: DeepLink['promote'];
  setOutsider: (task: BoardTask | null) => void;
  toast: ReturnType<typeof useToast>;
}) {
  // The id the drawer must show: the selection, or the deep link still in
  // flight. Only one of the two is set in the normal case.
  const wantId = selectedId ?? pendingSelect;
  const show = useCallback((card: string | null) => { setPendingSelect(null); setSelectedId(card); }, [setPendingSelect, setSelectedId]);
  // A link in flight goes first: the card it replaces is no longer where one is going.
  useBoardDrawerPlace({ board: global ? GLOBAL_BOARD : projectPath ?? null, card: pendingSelect ?? selectedId, title: selected?.text, show });
  const inFeed = !!wantId && tasks.some((t) => t.id === wantId);

  // Promote a deep-link target to the selection once the task lands in the
  // loaded list (the global board loads every project's tasks, so it will).
  useEffect(() => {
    if (!pendingSelect) return;
    if (tasks.some((t) => t.id === pendingSelect)) promote(pendingSelect);
  }, [pendingSelect, promote, tasks]);

  // An id outside the feed gets through anyway: the single resolver finds it and
  // the drawer opens. It re-runs on every change of `tasks` (the board refetches
  // on every `task:*` event), so it is also the beat that keeps `updatedAt` fresh
  // (the `bump` the drawer reloads its thread with) for a task not in the feed.
  const resolvedRef = useRef<{ id: string; feed: readonly BoardTask[] } | null>(null);
  useEffect(() => {
    if (!wantId) { setOutsider(null); resolvedRef.current = null; return; }
    if (inFeed) return; // the feed has it: nothing to look up
    // One request per (id, feed): settling the deep link changes
    // `pendingSelect`, and without this it would immediately ask again for nothing.
    if (resolvedRef.current?.id === wantId && resolvedRef.current.feed === tasks) return;
    resolvedRef.current = { id: wantId, feed: tasks };
    // True only when settling a deep link, not on a click on a step:
    // `topics:task-opened` releases the board's focus intent, and is emitted for
    // that and nothing else.
    const deepLink = pendingSelect === wantId;
    let alive = true;
    boardApi.resolve(wantId)
      .then((t) => {
        if (!alive) return;
        if (t) {
          setOutsider(t);
          if (deepLink) promote(wantId);
          return;
        }
        // That id does not exist: closing is the only honest answer, since
        // waiting for a task that will never arrive was the old fault. And the
        // dead end must be SAID: `topics:task-opened` does not mean "the drawer
        // opened", it means "the deep-link run is over". Without this line the
        // focus intent stayed armed and brought the window back to the board on
        // every store mutation, for the whole session.
        if (deepLink) {
          setPendingSelect(null);
          window.dispatchEvent(new CustomEvent('topics:task-opened'));
          // AND IT IS SAID. Until this card the dead end was mute: the drawer
          // did not open, `reflectTaskClose` wiped the path a heartbeat later,
          // and what had been asked for left no trace at all. `notify` was
          // wired for every other kind of permalink and never reached this
          // branch, because `case 'task'` of `openTabInApp` hands the route to
          // the board instead of resolving it itself.
          toast.warning(DEAD_TAB_MESSAGE);
        }
        setSelectedId((s) => (s === wantId ? null : s));
      })
      .catch(() => {
        resolvedRef.current = null; /* transport dropped: the next refetch retries */
        // The refetch will retry opening the drawer, but not the focus intent:
        // that is released anyway, because a dropped network is no good reason
        // to keep the user pinned to the board.
        if (deepLink) window.dispatchEvent(new CustomEvent('topics:task-opened'));
      });
    return () => { alive = false; };
    // `outsider` is left out of the dependencies on purpose: this effect WRITES it.
  }, [wantId, inFeed, tasks, pendingSelect, setPendingSelect, setSelectedId, promote, toast, setOutsider]);

  // URL ⇄ drawer reflection (GLOBAL board only — `/task/<id>` points at the
  // global board, matching buildTaskLink). Opening a drawer pushes `/task/<id>`;
  // closing it returns to '/' — so every open drawer has a copyable,
  // refresh-survivable URL and Back closes it. While a deep-link is still
  // resolving (pendingSelect set, task not yet loaded) leave the URL alone so
  // the incoming path isn't wiped before the drawer opens.
  //
  // ONLY WHILE THE BOARD IS THE TAB ON SCREEN. Reported 2026-09-03: drawer open,
  // switch to a project tab, reload: back on the kanban. The `/task/<id>` had
  // stayed in the URL after the switch, and the boot read it as a deep-link.
  // So the focus of the global board pane is part of what the URL mirrors: on
  // losing it the path goes back to '/', on regaining it the open drawer is
  // written again — both by REPLACING the entry, because changing tab is not a
  // navigation Back should walk through. Focus is device-local, so a detached
  // window mirrors its own board, not another window's.
  const boardFocused = usePaneStore((s) => parseUtilityPanelType(s.focusedPaneId ?? '') === 'board');
  const wasBoardFocused = useRef(boardFocused);
  useEffect(() => {
    if (!global) return;
    const focusChanged = wasBoardFocused.current !== boardFocused;
    wasBoardFocused.current = boardFocused;
    if (!boardFocused) {
      if (currentTaskTarget()) reflectTaskFocus(null);
      return;
    }
    if (selected) {
      if (focusChanged) reflectTaskFocus({ taskId: selected.id }, selected.text);
      else reflectTaskOpen({ taskId: selected.id }, selected.text);
      return;
    }
    if (pendingSelect) return; // deep-link mid-flight — keep the URL
    reflectTaskClose();
    // Depend on selectedId (primitive), NOT the `selected` object: its reference
    // churns on every board refetch while the id is what actually gates the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [global, selectedId, pendingSelect, boardFocused]);

  // Back/forward drive the drawer from history: the value-equality guard in
  // reflect* means setting the selection here won't re-push a duplicate entry.
  useEffect(() => {
    if (!global) return;
    return subscribePopstateTask((target) => setSelectedId(target?.taskId ?? null));
  }, [global, setSelectedId]);
}
