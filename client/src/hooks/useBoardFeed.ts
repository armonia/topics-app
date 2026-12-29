/**
 * useBoardFeed — the rows a board pane shows: read once per burst, never out of
 * order, and still while a card is in the hand.
 *
 * ## Why the general board does not fetch
 *
 * `GET /api/all-boards/tasks` measured on this machine on 2026-08-15: 467 root
 * tasks, 1,435,735 bytes, 145 ms. The pane re-issued exactly that request on
 * every `task:*` event, uncoalesced and unguarded, while `useGlobalBoard` was
 * already reading the same feed into `boardTasksStore` with both protections.
 * Ten agent moves in a burst were therefore ~14 MB and ten repaints to reach
 * ONE state, plus the real hazard: two overlapping reads coming back inverted
 * left the older snapshot on screen, and no later event exists to correct it.
 *
 * So in `all` mode there is no fetch here at all — the rows come from the
 * store, and `refetch()` asks its owner for a re-read (which is coalesced, so
 * a burst of askers still costs one read).
 *
 * The project / archive query stays local: nobody else wants those rows. Its
 * `task:*` frames are written into them (FEEDCOST-07) and it goes through the same `createCoalescedReader`, which is the whole reason this
 * hook exists as a hook: the guard is not something the next reader can forget.
 *
 * ## The drag freeze
 *
 * Replacing the rows mid-drag re-renders the columns under the pointer and the
 * gesture stutters or drops the card. The pane used to defer its own refetch,
 * which stopped working the moment the rows arrived from a store somebody else
 * writes. So the freeze moved to the READ side: between `beginDrag` and
 * `endDrag` the caller keeps seeing the snapshot it started the gesture on,
 * whoever writes in the meantime.
 *
 * IL RILASCIO DELLA LETTURA PARCHEGGIATA È UN TERZO GESTO, non la coda di
 * `endDrag`. Farla partire alla fine della gesture significava mandarla PRIMA
 * della PATCH del drop: la GET rispondeva con lo stato di partenza e la card
 * tornava nella colonna di prima per tutto un giro di rete — il drop sembrava
 * non aver preso. Chi scrive sa quando la scrittura è finita, quindi è lui a
 * chiamare `flushDeferredRead`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { boardApi, type BoardTask } from '../lib/board';
import { applyTaskFrame, createBoardRepair, isTaskFrame, type BoardRepair, type TaskFrame } from '../lib/boardFrames';
import type { WSMessage } from '../types';
import { toProjectListTask } from '../../../shared/board-feed';
import { createCoalescedReader, type Coalescer } from '../lib/burstCoalescer';
import {
  hasLoadedBoardTasks, patchBoardTask, requestBoardTasksRefresh,
  useBoardTasks, useBoardTasksError, useBoardTasksLoaded,
} from '../lib/boardTasksStore';
import { readBoardRowsCache, writeBoardRowsCache } from '../lib/boardRowsCache';
import { subscribeLifecycle } from '../lib/wsFrameBus';
import { tNow } from './useT';

/** Same window as the global feed's, and for the same reasons (useGlobalBoard). */
const COALESCE_WINDOW_MS = 400;

/**
 * How many closed cards a live project board loads until the person asks for
 * the rest. The same number the global feed is capped at (`DONE_FEED_LIMIT`):
 * the topics-app board answered 5.2 MB for 2,102 rows, 2,041 of them closed
 * (2026-12-15), and every task event re-read all of it. The archive view is
 * never capped: what was closed is what it is there to show.
 */
export const BOARD_DONE_LIMIT = 120;

/** Quale domanda risponde una lettura: la board, e se è l'archivio o i vivi. */
const queryKey = (projectId: string, showArchived: boolean) => `${projectId}|${showArchived ? 'archived' : 'live'}`;

/** The outcome of a read, carried through the order guard so that a superseded
 *  FAILURE cannot post its error over a newer success either. It carries the
 *  query it answers, so an answer to the PREVIOUS board never counts as the
 *  answer to this one. */
type Outcome =
  | { key: string; ok: true; rows: readonly BoardTask[]; olderDone: number }
  | { key: string; ok: false; message: string };

export interface BoardFeedOptions {
  /** 'all' = the cross-project feed (owned elsewhere) · 'project' = this board. */
  mode: 'project' | 'all';
  projectId: string;
  /** Project mode only: the archive is a different fetch, not a filter. */
  showArchived: boolean;
  /** The pane's error line: a message, or null when a read succeeds. */
  onError: (message: string | null) => void;
  /** Project mode: read every closed card (the workflow view). Off: the `BOARD_DONE_LIMIT`
   *  most recent, and the older ones a page at a time (`loadOlderDone`). */
  allDone: boolean;
  /** The pane's socket: project mode writes its `task:*` frames into the rows. */
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  /** Do this project's cards show here (the board itself and the projects merged into it)? */
  onBoard?: (projectId: string) => boolean;
}

export interface BoardFeed {
  tasks: readonly BoardTask[];
  loading: boolean;
  /** Re-read now. Coalesced, latest-wins, deferred while a card is dragged. */
  refetch: () => void;
  /** Optimistic patch of one row, before the server confirms it. */
  patchTask: (id: string, patch: Partial<BoardTask>) => void;
  /** A card left the ground: the rows freeze here. */
  beginDrag: () => void;
  /** The card landed (or the drag was cancelled): unfreeze. Does NOT read: the
   *  read that waited is released by `flushDeferredRead`, and WHEN is the
   *  caller's to decide (see the note above). */
  endDrag: () => void;
  /** Release the read parked during the drag, if there was one. Call it once the
   *  write the gesture produced has settled. */
  flushDeferredRead: () => void;
  /** Closed cards of this board that the capped read left on the server. */
  olderDone: number;
  /** One more page of the older closed cards. */
  loadOlderDone: () => void;
  /** Read every closed card while `need` holds: a view that shows them and cannot ask for more. */
  requireAllDone: (need: boolean) => void;
}

export function useBoardFeed({ mode, projectId, showArchived, onError, allDone, onMessage, onBoard }: BoardFeedOptions): BoardFeed {
  const isAll = mode === 'all';
  const globalTasks = useBoardTasks(isAll);
  const globalLoaded = useBoardTasksLoaded(isAll);
  // In 'all' mode the read happens in `useGlobalBoard`, so a failure of it can
  // only reach this pane through the store. Until it did, the general board was
  // the one board where a dead server looked like a quiet morning: the rows of
  // the previous read stayed on screen, the waiting ring stopped, and nothing
  // said why. The project mode below has said it since the day it was written.
  const globalError = useBoardTasksError(isAll);
  // The rows AND the query they answer, in one state. Keeping them together is
  // what makes "still loading" a derived value instead of a flag set from an
  // effect: switching board or opening the archive changes the key, and the
  // spinner is simply "the answer on hand is not for this question".
  //
  // THE SEED: the rows this very query answered last time, read synchronously
  // from the local copy. Without it a reload lands on empty columns until the
  // fetch comes back, and the answer to "was the board there on the first
  // frame" was no. `key` is set to the query the seed answers, so `loading`
  // stays false and the columns keep the geometry the reader left behind; the
  // fetch below leaves anyway and overwrites it.
  const [own, setOwn] = useState<{ key: string; rows: readonly BoardTask[]; olderDone?: number }>(() => {
    const k = queryKey(projectId, showArchived);
    const cached = readBoardRowsCache(k);
    return cached ? { key: k, rows: cached } : { key: '', rows: [] };
  });
  // The same value, readable by a frame before the next render.
  const ownRef = useRef(own);
  const commit = useCallback((next: typeof own) => { ownRef.current = next; setOwn(next); }, []);
  // Read by the loader when it fires, like the query below.
  const [needAllDone, setNeedAllDone] = useState(false);
  const everyDone = allDone || needAllDone;
  const allDoneRef = useRef(everyDone);
  const olderPagesRef = useRef({ key: '', pages: 0 });
  // The read the frames still owe, and how many reads are on the wire.
  const repair = useRef<BoardRepair | null>(null);
  const reading = useRef(0);
  const key = queryKey(projectId, showArchived);

  // The query lives in a ref because the reader owns a timer: rebuilding it on
  // every change of board would drop the pending tail. It reads the CURRENT
  // query when it fires instead. The effect that syncs it is declared BEFORE
  // the one that triggers a read, so a query change is written before it is used.
  const queryRef = useRef({ projectId, showArchived });
  useEffect(() => { queryRef.current = { projectId, showArchived }; }, [projectId, showArchived]);
  useEffect(() => { allDoneRef.current = everyDone; }, [everyDone]);
  const onErrorRef = useRef(onError);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);

  // The store's verdict, published on the pane's own error line. An effect and
  // not a render-time call because `onError` is the pane's `setState`: writing
  // to another component while rendering is the one thing React forbids
  // outright. `null` travels too — a read that comes back clears the line.
  useEffect(() => {
    if (!isAll) return;
    onErrorRef.current(globalError);
  }, [isAll, globalError]);

  // One reader per mount, recreated on demand: unmount nulls it out and under
  // StrictMode mount and unmount alternate (same shape as useGlobalBoard).
  const reader = useRef<Coalescer | null>(null);
  const ensure = useCallback(() => {
    if (reader.current === null) {
      reader.current = createCoalescedReader<Outcome>({
        windowMs: COALESCE_WINDOW_MS,
        load: async () => {
          const q = queryRef.current;
          const loadedKey = queryKey(q.projectId, q.showArchived);
          repair.current?.sent();
          reading.current++;
          try {
            const older = olderPagesRef.current;
            const olderPages = allDoneRef.current ? Infinity : older.key === loadedKey ? older.pages : 0;
            const page = await boardApi.listPage(q.projectId, q.showArchived
              ? { archived: true }
              : { doneLimit: BOARD_DONE_LIMIT, olderPages });
            const closed = page.tasks.filter((t) => t.status === 'done').length;
            return { key: loadedKey, ok: true, rows: page.tasks, olderDone: page.doneTotal === null ? 0 : Math.max(0, page.doneTotal - closed) };
          } catch (e) {
            return { key: loadedKey, ok: false, message: e instanceof Error ? e.message : tNow('board.loadFailed') };
          } finally {
            reading.current--;
          }
        },
        apply: (out) => {
          if (out.ok) {
            commit({ key: out.key, rows: out.rows, olderDone: out.olderDone });
            writeBoardRowsCache(out.key, out.rows);
            onErrorRef.current(null);
          } else {
            // A failed read still ANSWERS the question: the previous rows stay
            // on screen with the error above them, and the spinner goes. A
            // spinner that never ends is the one state that says nothing.
            commit({ ...ownRef.current, key: out.key });
            onErrorRef.current(out.message);
          }
        },
      });
    }
    return reader.current;
  }, [commit]);
  useEffect(() => () => { reader.current?.dispose(); reader.current = null; }, []);

  const draggingRef = useRef(false);
  const pendingRef = useRef(false);
  const refetch = useCallback(() => {
    if (draggingRef.current) { pendingRef.current = true; return; }
    if (isAll) requestBoardTasksRefresh();
    else ensure().trigger();
  }, [isAll, ensure]);

  // First read, and a fresh one on every change of query (board, archive view).
  // In 'all' mode the store is already live — asking again on every mount of a
  // board pane would be a second full read of the 1.4 MB feed for nothing — so
  // it only asks when nothing has ever landed in it.
  useEffect(() => {
    if (isAll) {
      if (!hasLoadedBoardTasks()) requestBoardTasksRefresh();
      return;
    }
    ensure().trigger();
  }, [isAll, projectId, showArchived, ensure]);

  // A RECONNECT IS A HOLE, NOT A PAUSE: the `task:*` broadcasts sent while the
  // socket was down are delivered to a socket that no longer exists and nothing
  // replays them. Same subscription as `syncWS` and `useTerminalLifecycle`; the
  // coalescer keeps it to one read.
  //
  // Project mode only. In `all` mode the feed's OWNER (`useGlobalBoard`)
  // subscribes to the same `open` and re-reads through the same coalescer;
  // asking from here as well made the page's FIRST open — which is not a
  // reconnect — a second network read of the whole feed at boot, because a
  // reader's ask is a change notice and never rides the boot window.
  useEffect(() => {
    if (isAll) return;
    return subscribeLifecycle((event) => {
      if (event === 'open') refetch();
    });
  }, [isAll, refetch]);

  // Project mode: the frames are the changes. The feed's owner does the same in `all` mode.
  const onBoardRef = useRef(onBoard);
  useEffect(() => { onBoardRef.current = onBoard; }, [onBoard]);
  useEffect(() => {
    if (isAll || !onMessage) return;
    const owed = createBoardRepair(refetch);
    repair.current = owed;
    const stop = onMessage((msg) => {
      const frame = msg as unknown as TaskFrame;
      if (!isTaskFrame(frame?.type)) return;
      const q = queryRef.current;
      const held = ownRef.current;
      const mine = (id: string | undefined) => id === undefined || id === q.projectId || !!onBoardRef.current?.(id);
      // Nothing read yet for this query: the frame has no rows to be written into.
      if (held.key !== queryKey(q.projectId, q.showArchived)) { if (mine(frame.projectId)) owed.note('read'); return; }
      const out = applyTaskFrame(held.rows, frame, { onBoard: mine, archived: q.showArchived, lean: (task) => toProjectListTask(task) as Partial<BoardTask> });
      if (out.rows !== held.rows) {
        commit({ ...held, rows: out.rows });
        writeBoardRowsCache(held.key, out.rows);
      }
      // A read already on the wire may answer with what was true before this
      // frame and write over it: the one after it has the last word.
      owed.note(reading.current > 0 && out.effect !== 'none' ? 'read' : out.effect);
    });
    return () => { stop(); owed.dispose(); repair.current = null; };
  }, [isAll, onMessage, refetch, commit]);

  const source = isAll ? globalTasks : own.rows;
  const sourceRef = useRef(source);
  useEffect(() => { sourceRef.current = source; }, [source]);
  // The frozen snapshot is STATE and not a ref: unfreezing has to re-render.
  const [frozen, setFrozen] = useState<readonly BoardTask[] | null>(null);
  const beginDrag = useCallback(() => {
    draggingRef.current = true;
    setFrozen(sourceRef.current);
  }, []);
  const endDrag = useCallback(() => {
    draggingRef.current = false;
    setFrozen(null);
  }, []);
  const flushDeferredRead = useCallback(() => {
    if (!pendingRef.current) return;
    pendingRef.current = false;
    refetch();
  }, [refetch]);

  const patchTask = useCallback((id: string, patch: Partial<BoardTask>) => {
    const applyTo = (rows: readonly BoardTask[]) => rows.map((t) => (t.id === id ? { ...t, ...patch } : t));
    if (isAll) patchBoardTask(id, patch);
    else commit({ ...ownRef.current, rows: applyTo(ownRef.current.rows) });
    // A patch written during a drag (a keyboard move ends the gesture with the
    // write, not before it) must show through the freeze, or the card snaps back
    // for as long as the gesture lasts.
    setFrozen((prev) => (prev ? applyTo(prev) : prev));
  }, [isAll, commit]);

  // Counted by the read of THIS query only: an answer for the previous board
  // must not offer that board's older cards here.
  const olderDone = !isAll && own.key === key ? own.olderDone ?? 0 : 0;
  const loadOlderDone = useCallback(() => {
    const older = olderPagesRef.current;
    olderPagesRef.current = { key, pages: older.key === key ? older.pages + 1 : 1 };
    ensure().trigger();
  }, [key, ensure]);
  // Every closed card wanted over a capped answer: ONE read of all of them.
  // Turned off, nothing is read: the rows on hand already hold more.
  const missingDone = olderDone > 0;
  useEffect(() => {
    if (everyDone && missingDone) ensure().trigger();
  }, [everyDone, missingDone, ensure]);

  return {
    tasks: frozen ?? source,
    loading: isAll ? !globalLoaded : own.key !== key,
    refetch,
    patchTask,
    beginDrag,
    endDrag,
    flushDeferredRead,
    olderDone,
    loadOlderDone,
    requireAllDone: setNeedAllDone,
  };
}
