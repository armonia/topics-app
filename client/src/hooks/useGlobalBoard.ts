/**
 * useGlobalBoard: the board of EVERY project, live. How many active tasks there
 * are and which ones, split by status.
 *
 * Single source: the global feed (`boardApi.listAll`) once on mount, then the
 * `task:*` frames of the WebSocket written over it (`boardFrames.ts`). "Active" means not yet `done` (the
 * server already excludes the archived ones). The count doubles as a visibility
 * gate: the "general board" row only appears while it is above zero.
 *
 * This hook used to do `.filter(...).length` and THROW AWAY the rows it had just
 * read, which meant the pinned tile's strip would have had to ask the server for
 * exactly those same rows to show them. One fetch, two consumers.
 *
 * Today there are more consumers (the "Board" tabs summarise the same statuses)
 * and they do not all live under this hook: the rows land in `boardTasksStore`,
 * which is where everyone else READS them from. The fetch and the WebSocket stay
 * here, so there is exactly one of each (see the note in `boardTasksStore.ts`).
 *
 * One fetch per EVENT, though, is not one fetch: the events arrive in bursts,
 * because it is agents that move the cards. The feed weighs 1.44 MB and costs
 * the server 175 ms (measured 2026-08-14), and the busiest minute of the last
 * three days holds 24 task updates: 34.6 MB downloaded and 24 repaints of the
 * board to arrive at ONE state. Refetches now go through `createCoalescedReader`,
 * which lets the first one leave immediately, folds the rest of the burst into a
 * single follow-up, and drops the answer of a run that has been superseded
 * (client/src/lib/burstCoalescer.ts).
 *
 * The other readers do not fetch: they take the rows from `boardTasksStore` and,
 * when they need a fresh one, ask through `requestBoardTasksRefresh`, which
 * lands in the coalescer above. See `useBoardFeed` for the numbers of the day
 * three of them were reading the same feed on their own.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import type { WSMessage } from '../types';
import { boardApi, type BoardTask, type TaskStatus } from '../lib/board';
import { groupByStatus } from '../lib/boardOrder';
import {
  applyBoardFrame, getBoardTasks, markBoardTasksFailed, setBoardTasks, setBoardTasksRefresher, subscribeBoardTasks,
} from '../lib/boardTasksStore';
import { createCoalescedReader, type Coalescer } from '../lib/burstCoalescer';
import { createBoardRepair, isTaskFrame, type BoardRepair, type TaskFrame } from '../lib/boardFrames';
import { BOOT_READ_TTL_MS } from '../lib/coalesceFetch';
import { subscribeLifecycle, subscribeReconnect } from '../lib/wsFrameBus';
import { isDocumentVisible, subscribeDocumentVisibility } from '../state/documentVisibility';
import { tNow } from './useT';

/**
 * How long the window is in which events fold into one. 400 ms: above the read
 * itself (175 ms), so two runs do not overlap in the normal case, and below the
 * point where a remote update starts reading as "the screen fell behind". The
 * first event of a burst does not wait either way.
 */
const COALESCE_WINDOW_MS = 400;

/**
 * The outcome of one read of the feed, carried whole into `apply`: a failed
 * read is an ANSWER to "must I keep waiting?", and it carries the reason with
 * it. Same shape as `useBoardFeed`'s `Outcome`.
 */
type GlobalReadOutcome =
  | { ok: true; rows: readonly BoardTask[] }
  | { ok: false; message: string };

export interface GlobalBoard {
  /** Tasks not yet `done`, across every project. */
  activeCount: number;
  /**
   * The rows per kanban column, ordered the way the board shows them.
   *
   * It changes only when the SHAPE of the board changes (a card enters,
   * leaves, changes column or project): a frame that rewrites a title or a
   * dispatch chip leaves it as it was, rows included. Whoever needs the live
   * row reads `boardTasksStore` (`useBoardTasks`), like the board itself does.
   */
  byStatus: Record<TaskStatus, BoardTask[]>;
}

/**
 * THE SHAPE, NOT THE ROWS: what `App` actually reads of the board.
 *
 * This hook lives in `App`, and it was subscribed to EVERY write of the store:
 * an agent at work re-emits its row every few seconds, the store absorbs each
 * frame (`applyBoardTaskFrame`), and each absorption re-rendered `App` - the
 * sidebar, every resident pane and the board under them - to repaint a title
 * only the board shows. What leaves this hook is the count of active cards and
 * `byStatus`, which the sidebar reduces to cards per column and per project
 * (`BoardTileCounts`): id, status and project are all it can see. So the
 * subscription compares those, and hands back the SAME object while they hold.
 *
 * Module state and not a ref: the store is one per document, and so is its
 * summary. The key is the identity of the rows array, which the store replaces
 * on every real change and keeps on a repeated feed.
 */
let summaryRows: readonly BoardTask[] | null = null;
let summaryShape = '';
let summary: GlobalBoard | null = null;

function boardShape(tasks: readonly BoardTask[]): string {
  let shape = '';
  for (const t of tasks) shape += `${t.id}\u0000${t.status}\u0000${t.projectId}\u0001`;
  return shape;
}

function getGlobalBoardSummary(): GlobalBoard {
  const tasks = getBoardTasks();
  if (summary && tasks === summaryRows) return summary;
  summaryRows = tasks;
  const shape = boardShape(tasks);
  if (summary && shape === summaryShape) return summary;
  summaryShape = shape;
  let activeCount = 0;
  for (const task of tasks) if (task.status !== 'done') activeCount++;
  // Stesso ordinamento della board vera, così la fascia non racconta un ordine
  // diverso da quello che si vede aprendola. Scope `cross-project`: qui i task
  // vengono da board diverse e `kanbanOrder` non si confronta fra sequenze
  // indipendenti (vedi `lib/boardOrder`).
  summary = { activeCount, byStatus: groupByStatus(tasks, 'cross-project') };
  return summary;
}

/** A window nobody is looking at. `document.hidden` and not the focus test of
 *  `isWindowAwake`: an app merely BEHIND another still shows its board on
 *  screen, and a board that stopped updating while you can read it is a lie. */
function windowHidden(): boolean {
  return !isDocumentVisible();
}

export function useGlobalBoard(
  onMessage?: (handler: (msg: WSMessage) => void) => () => void,
): GlobalBoard {
  const board = useSyncExternalStore(subscribeBoardTasks, getGlobalBoardSummary, getGlobalBoardSummary);
  // A refresh that came due while the window was hidden. It is remembered, not
  // dropped: the moment somebody looks again, ONE read brings back whatever the
  // agents did in the meantime.
  const missedWhileHidden = useRef(false);
  // A CHANGE WAS ANNOUNCED since the last read (a `task:*` frame, a reconnect,
  // a reader asking): the next read has to reach the server. Only the reads of
  // the BOOT — the mount read and the first socket-open re-read, a few hundred
  // ms apart — may share the app-wide coalescer's window (BOOT_READ_TTL_MS):
  // they ask the same question. A read that answers an event does not: it
  // asks "what is the state AFTER this event", and with the TTL on every read
  // the tail read of a burst got the pre-burst snapshot handed back, with no
  // later event to correct it (BOARD-19, 2026-09-06).
  const changeNoticed = useRef(false);
  // The read the frames still owe, and how many reads are on the wire.
  const repair = useRef<BoardRepair | null>(null);
  const reading = useRef(0);

  // One coalescer per mount: `useRef` and not `useMemo`, because React is free
  // to discard a `useMemo` value whenever it likes and this one owns a timer
  // that has to be cleared on unmount. It is recreated on demand because unmount
  // nulls it out, and under StrictMode mount and unmount alternate.
  const coalescer = useRef<Coalescer | null>(null);
  const ensure = useCallback(() => {
    if (coalescer.current === null) {
      // The reader carries the order guard with it: two overlapping reads can
      // come back in the wrong order and the last writer wins, which would
      // leave the store behind with no later event to correct it.
      coalescer.current = createCoalescedReader<GlobalReadOutcome>({
        windowMs: COALESCE_WINDOW_MS,
        load: async () => {
          // The notice is consumed HERE and not where it is raised: a trigger
          // that lands inside the coalescer's window becomes the tail read,
          // and it is that read — the last one, later than the last event —
          // that must not be served from the window.
          const noticed = changeNoticed.current;
          changeNoticed.current = false;
          repair.current?.sent();
          reading.current++;
          try {
            const rows = await boardApi.listAll(undefined, noticed ? undefined : { ttlMs: BOOT_READ_TTL_MS });
            return { ok: true, rows };
          } catch (e) {
            // THE MESSAGE IS TAKEN HERE, where it is still an error. This
            // branch was `catch { return null }`: the failure was thrown away
            // at the exact point where it existed, and downstream nobody could
            // tell "the server is not answering" from "there is nothing to
            // show". The project twin (`useBoardFeed`) has carried this same
            // outcome shape into its `apply` since the day it was written.
            return { ok: false, message: e instanceof Error ? e.message : tNow('board.loadFailed') };
          } finally {
            reading.current--;
          }
        },
        apply: (out) => { if (out.ok) setBoardTasks(out.rows); else markBoardTasksFailed(out.message); },
      });
    }
    return coalescer.current;
  }, []);

  useEffect(() => {
    // The first read of the global feed.
    ensure().trigger();
    // Readers of the store ask for a re-read through here instead of opening a
    // second fetch of the same 1.4 MB feed. A reader that asks was told
    // something changed (the board pane's own `task:*` handler runs BEFORE
    // this hook's, App's effects being the last to run): its read is fresh.
    const unregister = setBoardTasksRefresher(() => { changeNoticed.current = true; ensure().trigger(); });
    return () => {
      unregister();
      coalescer.current?.dispose();
      coalescer.current = null;
    };
  }, [ensure]);

  useEffect(() => {
    if (!onMessage) return;
    const owed = createBoardRepair(() => { changeNoticed.current = true; ensure().trigger(); });
    repair.current = owed;
    const stop = onMessage((msg) => {
      const frame = msg as unknown as TaskFrame;
      if (!isTaskFrame(frame?.type)) return;
      // AN INVISIBLE WINDOW PAYS NOTHING PER MOVE: it remembers, and reads once
      // when somebody looks again.
      if (windowHidden()) { missedWhileHidden.current = true; changeNoticed.current = true; return; }
      // The frame is the change: it is written in, and only what it cannot say
      // is read (FEEDCOST-07).
      const effect = applyBoardFrame(frame);
      // The boot's second read may still be waiting in the coalescer: served from
      // the shared window it would write the board of before this frame over it.
      if (effect !== 'none') changeNoticed.current = true;
      // A read already on the wire may answer with what was true before this
      // frame and write over it: the one after it has the last word.
      owed.note(reading.current > 0 && effect !== 'none' ? 'read' : effect);
    });
    return () => { stop(); owed.dispose(); repair.current = null; };
  }, [onMessage, ensure]);

  // Back in view: pay the ONE read that was owed, whatever the burst was.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      if (windowHidden() || !missedWhileHidden.current) return;
      missedWhileHidden.current = false;
      ensure().trigger();
    };
    return subscribeDocumentVisibility(onVisibility);
  }, [ensure]);

  // A RECONNECT IS A HOLE, NOT A PAUSE. Every `task:*` broadcast sent while the
  // socket was down (a server reload takes seconds and the agents keep moving
  // cards) was delivered to a socket that no longer exists: nothing replays it,
  // so without this the store keeps the pre-reload state until something else
  // happens to move. Same subscription as `state/pane/middleware/syncWS.ts` and
  // `useTerminalLifecycle`. With the coalescer it costs one read per reconnect.
  //
  // The FIRST open of the page is not a reconnect: nothing was missed, and its
  // re-read is the boot's second ask of the same question, which the app-wide
  // window answers (BOOT-NET-01). A RE-open is the hole, and its read must
  // reach the server. The reconnect marker is subscribed first so that it runs
  // before the trigger below on the same `open` (the bus keeps handlers in
  // subscription order).
  useEffect(() => {
    const stopReconnectListener = subscribeReconnect(() => { changeNoticed.current = true; });
    const stopOpenListener = subscribeLifecycle((event) => {
      if (event !== 'open') return;
      // Same gate, same debt: a hidden window records the hole and fills it when
      // it is looked at again.
      if (windowHidden()) { missedWhileHidden.current = true; return; }
      ensure().trigger();
    });
    return () => { stopReconnectListener(); stopOpenListener(); };
  }, [ensure]);

  return board;
}
