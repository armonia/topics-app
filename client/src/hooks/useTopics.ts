import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { whenArrivalsOpen } from '../state/tabArrivals';
import { pruneBrowserHistory } from '../lib/browserHistoryPrune';
import type { Topic, CreateTopicRequest, UpdateTopicRequest } from '../types';
import { ApiError, projectsApi, topicsApi } from '../lib/api';
import { markProjectArchived } from '../state/archivedProjects';
import { setProjectArchived } from '../lib/projectFamilyApi';
import { whenIdle } from '../lib/whenIdle';
import type { GestureOptions } from '../lib/shell/personGesture';
import { createThrottledLocalWriter } from '../lib/throttledLocalWrite';
import { useRefMirror } from './useRefMirror';
import {
  ARCHIVED_CACHE_KEY,
  createTopicsCacheWriter,
  emptyBuckets,
  keepAnnounced,
  mergeBuckets,
  persistBuckets,
  readTopicCaches,
  replaceArchived,
  replaceLive,
  toListShape,
  upsertTopics,
  removeTopic,
  sweepArchive,
  vanishedFrom,
  type BucketsKnown,
  type TopicBuckets,
} from './topicBuckets';
import { forgetTopicPreviews } from '../state/topicPreviews';
import { reopenedOnServer } from '../state/reopenings';
import { attachArchive, neededTopics, subscribeNeededTopics } from '../state/topicNeeds';
import { topicBySessionKey } from '../lib/topicList';
import { shouldRetryTopicsLoad, topicsRetryDelayMs } from './topicsRetry';
import { markRowLeaving, topicRowExitKey } from '../lib/rowExit';
import { isInProject } from '../state/projectRoots';
import { projectFolders } from '../state/projectFolders';
import { browserPaneIdsOfFolders } from '../state/pane/adapters/browserOriginStore';
import type { ClosedTabRecord } from '../state/pane/adapters/closedTabRecord';
import { tNow } from './useT';

/**
 * The caches of this hook go through a throttled writer, and it is not a
 * micro-optimisation: `topics-cache` was the whole topics map (about 1 MB on a
 * workspace of a thousand topics) and it used to be rewritten on EVERY change
 * of the state, so a burst of WebSocket updates was a burst of megabytes into
 * the WebKit localStorage journal, which is never checkpointed while the
 * webview lives. Two seconds of window, plus the skip when the bytes are
 * identical, and the burst costs one write or none. Nobody reads these keys
 * before the next boot, and the writer flushes on `pagehide`, so the delay
 * costs nothing. See `lib/throttledLocalWrite.ts`. The live topics wait a
 * whole minute and write only what changed (`createTopicsCacheWriter`).
 *
 * And the map is in TWO halves (see `topicBuckets.ts`): the live topics are
 * the boot list and `topics-cache`; of the archived ones - 1,535 of 1,554 on the
 * workspace this was measured on - a window holds a sample and the chats somebody
 * names, and all of them only while a surface searches them. None is cached.
 */
const TOPICS_CACHE_DEBOUNCE_MS = 2000;
const liveCacheWriter = createTopicsCacheWriter();
const workspaceProjectsCacheWriter = createThrottledLocalWriter({
  key: 'workspace-projects-cache',
  debounceMs: TOPICS_CACHE_DEBOUNCE_MS,
});

/**
 * The archived copy an earlier build wrote. Nothing reads it any more, and it
 * was most of the localStorage quota, so it goes once, on the first persist.
 */
function dropLegacyArchivedCache(): void {
  try {
    localStorage.removeItem(ARCHIVED_CACHE_KEY);
  } catch {
    // Storage can refuse the call; the copy is dead weight, not state.
  }
}

interface Announced { count: number; last: Map<string, number> }

/** Chats asked by name in one request (the server takes 200). */
const NAMED_PER_REQUEST = 100;
/** Archived chats that gather past the last sweep before the next one. */
const SWEEP_SLACK = 200;

const announcedSince = (announced: Announced, asked: number): string[] =>
  [...announced.last].filter(([, at]) => at > asked).map(([id]) => id);

function getInitialBuckets(): TopicBuckets {
  try {
    return readTopicCaches(localStorage);
  } catch {
    return emptyBuckets();
  }
}

function getInitialWorkspaceProjects(): string[] {
  try {
    const cached = localStorage.getItem('workspace-projects-cache');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch { /* unreadable cache: start empty until the server answers */ }
  return [];
}

/** For who waits for the answer and says itself what went wrong. */
export interface TopicAskOpts { signal?: AbortSignal; onFail?: (err: unknown) => void }
/** ONE topic by id; `null` when it is gone or the server did not answer. */
export type EnsureTopic = (id: string, opts?: TopicAskOpts & { reopen?: boolean }) => Promise<Topic | null>;

export function useTopics() {
  const [buckets, setBuckets] = useState<TopicBuckets>(getInitialBuckets);
  const bucketsRef = useRefMirror(buckets);
  /** Whether the live list was answered once (see persistBuckets), and whether the WHOLE archive is in memory now. */
  const knownRef = useRef<BucketsKnown>({ live: false, archived: false });
  const archiveScheduledRef = useRef(false);
  const [workspaceProjects, setWorkspaceProjects] = useState<string[]>(getInitialWorkspaceProjects);
  const [worktreeRoots, setWorktreeRoots] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /**
   * The announcements applied so far, counted, with the last one of each topic.
   * A list is what the server read at that moment: a move announced while the
   * answer travelled is newer, and replacing the whole list put the chat back
   * where it was, until a reload (29/12). So a reading notes the count when it
   * is asked for, and on arrival leaves alone the topics announced since.
   */
  const announcedRef = useRef<Announced>({ count: 0, last: new Map() });

  /** The one map every consumer reads: both halves, one lookup. */
  const topics = useMemo(() => mergeBuckets(buckets), [buckets]);
  const mergedRef = useRefMirror(topics);

  /** Chats being reopened by this window: an answer read before the server did it must not close their tab. */
  const reopeningRef = useRef(new Map<string, number>());
  const askLaterRef = useRef<() => void>(() => {});
  const whileReopening = useCallback(async <T,>(id: string, work: () => Promise<T>): Promise<T> => {
    const open = reopeningRef.current;
    open.set(id, (open.get(id) ?? 0) + 1);
    try {
      return await work();
    } catch (err) {
      // `lookUp` left it alone until now. It asks again, but not at once: the server has just refused.
      askLaterRef.current();
      throw err;
    } finally {
      const left = (open.get(id) ?? 1) - 1;
      if (left > 0) open.set(id, left); else open.delete(id);
      // Newer than any list asked for before now.
      const announced = announcedRef.current;
      announced.last.set(id, ++announced.count);
    }
  }, []);

  /**
   * ONE topic, from the map or from the server. The map is the live list plus
   * a part of the archive; a link, a notification or a tab can name any closed
   * chat, and `GET /api/topics/:id` answers for any one of them. `reopen` is the
   * 2-state model's "open": an archived topic is unarchived on the server BEFORE
   * it enters the map, so the validation that evicts archived tabs never sees it
   * archived. The coordinator lives archived by design, and is never unarchived.
   * `null` when the topic is gone (404) or the server did not answer.
   */
  const ensureTopic: EnsureTopic = useCallback(async (id, opts) => {
    const known = bucketsRef.current.live[id] ?? bucketsRef.current.archived[id];
    if (known) return known;
    const read = async (): Promise<Topic> => {
      const topic = toListShape(await topicsApi.get(id, opts?.signal));
      return opts?.reopen && topic.archived && !topic.isGlobalOrchestrator ? toListShape(await topicsApi.archive(id, false, opts.signal)) : topic;
    };
    try {
      const topic = await (opts?.reopen ? whileReopening(id, read) : read());
      setBuckets(prev => upsertTopics(prev, [topic]));
      return topic;
    } catch (err) {
      console.warn(`Topic ${id} could not be resolved:`, err);
      opts?.onFail?.(err);
      return null;
    }
  }, [bucketsRef, whileReopening]);

  /**
   * Puts an answer about archived chats in the map, leaving alone what moved
   * while it travelled: a chat announced since, or one this window is reopening.
   */
  const settle = useCallback((asked: number, put: (prev: TopicBuckets) => TopicBuckets, along?: () => void) => {
    whenArrivalsOpen(() => {
      const newer = announcedSince(announcedRef.current, asked);
      const reopening = [...reopeningRef.current.keys()];
      setBuckets(prev => {
        const next = keepAnnounced(put(prev), prev, [...newer, ...reopening]);
        return reopening.filter((id) => !(id in prev.live) && !(id in prev.archived)).reduce(removeTopic, next);
      });
      along?.();
    });
  }, []);

  // Who waits for the archive is told once it is DRAWN: told when it lands, a search would
  // draw one frame that waits for nothing and finds nothing. The count commits with it.
  const [arrivals, setArrivals] = useState(0);
  const onArrivalRef = useRef<(() => void) | null>(null);
  useEffect(() => { onArrivalRef.current?.(); onArrivalRef.current = null; }, [arrivals]);

  /** The whole archive, while a surface searches it (`state/topicNeeds.ts`). */
  const loadArchive = useCallback(async (): Promise<boolean> => {
    try {
      const asked = announcedRef.current.count;
      const data = await topicsApi.getArchived();
      knownRef.current.archived = true;
      await new Promise<void>((drawn) => {
        onArrivalRef.current = drawn;
        settle(asked, prev => replaceArchived(prev, data.topics), () => setArrivals((n) => n + 1));
      });
      // The whole topic set is known now: a history whose topic is not in it
      // belongs to a deleted topic (see `browserHistoryPrune.ts`).
      pruneBrowserHistory(new Set([...Object.keys(bucketsRef.current.live), ...Object.keys(data.topics)]));
      return true;
    } catch (err) {
      console.error('Failed to load archived topics:', err);
      return false;
    }
  }, [bucketsRef, settle]);

  const sweptRef = useRef(0);
  const sweep = useCallback(() => {
    knownRef.current.archived = false;
    setBuckets(prev => {
      const next = sweepArchive(prev, neededTopics());
      sweptRef.current = Object.keys(next.archived).length;
      return next;
    });
  }, []);
  useEffect(() => attachArchive({ load: loadArchive, drop: sweep }), [loadArchive, sweep]);

  // What left the archive takes its preview with it. And chats closed one by one,
  // here or elsewhere, gather in it: past a few hundred they are swept too.
  const archivedBefore = useRef(buckets.archived);
  useEffect(() => {
    const before = archivedBefore.current;
    archivedBefore.current = buckets.archived;
    if (before === buckets.archived) return;
    forgetTopicPreviews(Object.keys(before).filter((id) => !(id in buckets.archived) && !(id in buckets.live)));
    if (!knownRef.current.archived && Object.keys(buckets.archived).length > sweptRef.current + SWEEP_SLACK) sweep();
  }, [buckets, sweep]);

  /**
   * What stands for the archive the rest of the time. ONCE, after the first frame,
   * and again with the next `loadTopics` (the mount, every return of the socket)
   * when it did not arrive: never on a timer, the boot was freed of this on purpose.
   */
  const loadSample = useCallback(async (): Promise<void> => {
    try {
      const asked = announcedRef.current.count;
      const data = await topicsApi.getArchiveSample();
      // `sweepArchive` after: a server that does not know the sample sends the whole archive.
      settle(asked, prev => {
        const next = upsertTopics(prev, Object.values(data.topics));
        if (data.part || knownRef.current.archived) { sweptRef.current = Object.keys(next.archived).length; return next; }
        const swept = sweepArchive(next, neededTopics());
        sweptRef.current = Object.keys(swept.archived).length;
        return swept;
      });
    } catch (err) {
      console.error('Failed to load the archive sample:', err);
      archiveScheduledRef.current = false;
    }
  }, [settle]);

  /**
   * The chats somebody names and the map does not hold: an open tab, a pin, a lit
   * chat, the parent of a live one. A closed one enters the archived half, and
   * its tab closes there (`usePanelLifecycle`, validation). What the server did not
   * answer stays unknown, and an unknown chat keeps its tab: only an answer closes it.
   */
  const lookupRef = useRef({ asking: new Set<string>(), gone: new Set<string>(), refused: false, failures: 0, timer: null as ReturnType<typeof setTimeout> | null });
  const lookUpRef = useRef<() => void>(() => {});
  const lookUp = useCallback((also: readonly string[] = []) => {
    const look = lookupRef.current;
    // Before the live list, every open tab would look unknown.
    if (!knownRef.current.live || look.timer || look.refused) return;
    const held = bucketsRef.current;
    const map = mergedRef.current;
    const has = (name: string) => name in held.live || name in held.archived || !!topicBySessionKey(map, name);
    const names = new Set([...neededTopics(), ...also]);
    for (const t of Object.values(held.live)) {
      const parent = t.subagentOf ?? t.adoptedBy;
      if (parent) names.add(parent);
    }
    // One being reopened would answer «archived», which is not taken in while it is: asked
    // again at each answer, it was a request and a redraw every 10 ms until the server was done.
    const reopening = reopeningRef.current;
    const missing = [...names].filter((name) => !look.asking.has(name) && !look.gone.has(name) && !reopening.has(name) && !has(name));
    for (let i = 0; i < missing.length; i += NAMED_PER_REQUEST) {
      const batch = missing.slice(i, i + NAMED_PER_REQUEST);
      for (const name of batch) look.asking.add(name);
      const asked = announcedRef.current.count;
      void topicsApi.getNamed(batch).then((found) => {
        look.failures = 0;
        if (!found) { look.refused = true; return; }
        const list = Object.values(found);
        const answered = new Set(list.flatMap((t) => [t.id, t.sessionKey]));
        for (const name of batch) if (!answered.has(name)) look.gone.add(name);
        if (list.length > 0) settle(asked, prev => upsertTopics(prev, list));
      }, (err: unknown) => {
        console.warn('Chats could not be looked up:', err);
        askLaterRef.current();
      }).finally(() => { for (const name of batch) look.asking.delete(name); });
    }
  }, [bucketsRef, mergedRef, settle]);
  useEffect(() => {
    askLaterRef.current = () => {
      const look = lookupRef.current;
      look.timer ??= setTimeout(() => { look.timer = null; lookUpRef.current(); }, topicsRetryDelayMs(look.failures++));
    };
  }, []);
  useEffect(() => { lookUpRef.current = lookUp; lookUp(); }, [buckets, lookUp]);
  useEffect(() => subscribeNeededTopics(() => lookUp()), [lookUp]);
  useEffect(() => {
    const look = lookupRef.current;
    return () => { if (look.timer) clearTimeout(look.timer); };
  }, []);

  /**
   * The retry waiting to fire, and how many have failed in a row before it.
   *
   * The timer lives in a ref because it has to be CLEARED before another one
   * is armed: on the socket's return `useReconnectCatchUp` calls `loadTopics`
   * while a retry is still pending, and without this the two branches would
   * have multiplied instead of replacing each other - two independent retry
   * chains against the same dead server, then four.
   */
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);
  useEffect(() => () => {
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
  }, []);

  /** Readings of the list, in the order they were asked for: an older one that answers last is dropped. */
  const readingRef = useRef({ asked: 0, applied: 0 });

  const loadTopics = useCallback(async () => {
    const reading = ++readingRef.current.asked;
    const asked = announcedRef.current.count;
    try {
      setLoading(true);
      setError(null);
      // Timeout after 6s — fall back to cache instead of hanging forever
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      let data: Awaited<ReturnType<typeof topicsApi.getAll>>;
      try {
        data = await topicsApi.getAll(controller.signal);
      } finally {
        clearTimeout(timer);
      }
      // The boot reading and the one of the first open can overlap on a slow line.
      if (reading < readingRef.current.applied) return;
      readingRef.current.applied = reading;
      knownRef.current.live = true;
      // The server answered: the retry ladder starts over, so the next failure
      // waits three seconds and not a minute.
      retryAttemptRef.current = 0;
      // The server answers again: what was given up on, or waits for its retry, is asked now.
      const look = lookupRef.current;
      look.gone.clear();
      look.refused = false;
      look.failures = 0;
      if (look.timer) { clearTimeout(look.timer); look.timer = null; }
      // A live topic that is in neither half of the fresh list was archived on
      // another device while this one was disconnected, or deleted. While a search
      // holds the whole archive it is asked for, or the search would miss it; the
      // rest of the time only a chat somebody names matters, and `lookUp` asks it.
      const vanished = knownRef.current.archived ? vanishedFrom(bucketsRef.current, data.topics) : [];
      const apply = () => {
        const newer = announcedSince(announcedRef.current, asked);
        setBuckets(prev => keepAnnounced(replaceLive(prev, data.topics), prev, newer));
      };
      // The list can bring a chat this window is making, before the answer to its request: it waits like the server's
      // announcement of it (`tabArrivals`). Without a newcomer nothing is held: applied later, an older list would take
      // the new chat away.
      const { live, archived } = bucketsRef.current;
      if (Object.keys(data.topics).some((id) => !live[id] && !archived[id])) whenArrivalsOpen(apply);
      else apply();
      if (vanished.length > 0) lookUp(vanished);
      if (data.worktreeRoots) setWorktreeRoots(data.worktreeRoots);
      if (data.workspaceProjects) {
        setWorkspaceProjects(data.workspaceProjects);
        workspaceProjectsCacheWriter.write(() => JSON.stringify(data.workspaceProjects));
      }
      // The archive comes AFTER the first frame, not with it: this is the
      // boot path and every WS reconnect, and 99% of the rows are archived.
      if (!archiveScheduledRef.current) {
        archiveScheduledRef.current = true;
        whenIdle(() => { void loadSample(); });
      }
    } catch (err: unknown) {
      console.error('Failed to load topics:', err);
      // Narrow the opaque caught value to the Error-ish fields we read.
      const errLike = (err ?? {}) as { name?: unknown; message?: unknown };
      const isTimeout = errLike.name === 'AbortError';
      const httpStatus = err instanceof ApiError ? err.status : null;
      const hasCachedData = Object.keys(bucketsRef.current.live).length > 0;
      if (hasCachedData) {
        // "Server unreachable" was the sentence for EVERY failure, and it is
        // false in exactly the case that just stopped being ignored: a 400 or
        // a 500 is a perfectly reachable server that is refusing. Whoever
        // reads the line at the foot of the sidebar does different things on
        // "it is not answering" than on "it answered no", starting with
        // opening the server log.
        setError(
          isTimeout ? tNow('topics.slowCached')
            : httpStatus !== null ? tNow('topics.refusedCached', { status: httpStatus })
              : tNow('topics.unreachableCached'),
        );
      } else {
        setError(isTimeout ? tNow('topics.retrying') : (err instanceof Error ? err.message : tNow('topics.loadFailed')));
      }
      // RETRY, WITH A BRAKE. What decides lives in `topicsRetry.ts`, together
      // with the reason for every branch: an HTTP refusal is a failure like a
      // timeout or a network error (it used to fall outside both, and the
      // amber notice stayed lit for the rest of the session), a 401/403 of
      // identity is not, because that one already has `markUnpaired` and a
      // screen that says how to get out of it.
      //
      // And the call was RECURSIVE under a comment promising "auto-retry
      // once": against a dead server, one request every three seconds for
      // ever. Now it doubles up to a minute and stops there - what stops is
      // the LADDER, not the retrying.
      if (shouldRetryTopicsLoad({
        name: errLike.name,
        message: errLike.message,
        status: httpStatus,
      })) {
        const attempt = retryAttemptRef.current;
        retryAttemptRef.current = attempt + 1;
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          void loadTopics();
        }, topicsRetryDelayMs(attempt));
      }
    } finally {
      setLoading(false);
    }
  }, [bucketsRef, lookUp, loadSample]);

  const createTopic = useCallback(async (data: CreateTopicRequest): Promise<Topic | null> => {
    try {
      setError(null);
      const topic = await topicsApi.create(data);
      setBuckets(prev => upsertTopics(prev, [topic]));
      return topic;
    } catch (err) {
      console.error('Failed to create topic:', err);
      setError(err instanceof Error ? err.message : tNow('topics.createFailed'));
      return null;
    }
  }, []);

  const updateTopic = useCallback(async (id: string, data: UpdateTopicRequest, options?: GestureOptions): Promise<Topic | null> => {
    try {
      setError(null);
      const topic = await topicsApi.update(id, data, options);
      setBuckets(prev => upsertTopics(prev, [topic]));
      return topic;
    } catch (err) {
      console.error('Failed to update topic:', err);
      setError(err instanceof Error ? err.message : tNow('topics.updateFailed'));
      return null;
    }
  }, []);

  const archiveTopic = useCallback(async (id: string, archived: boolean = true, opts?: TopicAskOpts): Promise<boolean> => {
    const before = bucketsRef.current.live[id] ?? bucketsRef.current.archived[id];
    const stamp = new Date().toISOString();
    // The flag flip moves the topic from one half to the other: `upsertTopics`
    // reads the flag and does the move, optimistic and reconciled alike.
    const flip = (prev: TopicBuckets, to: boolean, when: (t: Topic) => boolean = () => true): TopicBuckets => {
      const topic = prev.live[id] ?? prev.archived[id];
      return topic && when(topic) ? upsertTopics(prev, [{ ...topic, archived: to, updatedAt: stamp }]) : prev;
    };
    try {
      setError(null);
      // The row leaves the column with this flip: its exit is recorded first,
      // while it is still on screen (lib/rowExit).
      if (archived) markRowLeaving(topicRowExitKey(id));
      // Optimistic update: immediately set archived flag to prevent count flash
      setBuckets(prev => flip(prev, archived));
      const topic = await (archived ? topicsApi.archive(id, true) : whileReopening(id, () => topicsApi.archive(id, false, opts?.signal)));
      // Reconcile with server response
      setBuckets(prev => upsertTopics(prev, [topic]));
      return true;
    } catch (err) {
      console.error('Failed to archive topic:', err);
      // Rollback to what it was, and not to the opposite of what was asked: a chat that was
      // open already became archived here alone. What the server said meanwhile stays.
      setBuckets(prev => flip(prev, before?.archived ?? !archived, (t) => t.updatedAt === stamp));
      if (opts?.onFail) opts.onFail(err);
      else setError(err instanceof Error ? err.message : tNow('topics.archiveFailed'));
      return false;
    }
  }, [bucketsRef, whileReopening]);

  /** `false` when refused; a restore answers with what the archive had been told to `remember`. */
  const archiveProject = useCallback(async (projectPath: string, archived: boolean = true, closedTabs: ClosedTabRecord[] = [], remember?: unknown): Promise<false | { remember?: unknown }> => {
    const flip = (prev: TopicBuckets, ids: ReadonlySet<string>, to: boolean): TopicBuckets => {
      const now = new Date().toISOString();
      const changed = [...Object.values(prev.live), ...Object.values(prev.archived)]
        .filter((topic) => ids.has(topic.id))
        .map((topic) => ({ ...topic, archived: to, updatedAt: now }));
      return upsertTopics(prev, changed);
    };
    // Only the chats this gesture closes: a refused archive must not reopen the others.
    const closing = new Set(archived
      ? Object.values(bucketsRef.current.live).filter((t) => !t.archived && isInProject(t.projectPath, projectPath)).map((t) => t.id)
      : []);
    // Restoring the row puts it back, archiving removes it: the same call, undone.
    let undoRow: (() => Promise<void>) | null = null;
    let noRow = false;
    const setRow = async () => {
      const row = await projectsApi.byPath(projectPath);
      // No row (a folder nobody registered, or one gone from disk): the chats are all there is.
      if (!row) { noRow = true; return; }
      await setProjectArchived(row.id, archived);
      markProjectArchived(projectPath, archived);
      undoRow = async () => {
        await setProjectArchived(row.id, !archived);
        markProjectArchived(projectPath, !archived);
      };
    };
    try {
      // The server knows what the archive closed, working copies included: one request.
      if (!archived) {
        const result = await topicsApi.bulkArchive(projectPath, false, { restoreGesture: true });
        setBuckets(prev => upsertTopics(prev, result.topics));
        await setRow();
        return { remember: result.remember };
      }
      // Archiving marks the row first: it is the step that can be refused.
      await setRow();
      // Optimistic update: immediately set archived flag on the chats being closed
      setBuckets(prev => flip(prev, closing, true));
      // The server matches the folder exactly: the project's worktrees are asked for one by one.
      const known = bucketsRef.current;
      const folders = projectFolders(projectPath, [...Object.values(known.live), ...Object.values(known.archived)]);
      // With no row to mark, a pinned browser closed long ago would keep the entry up.
      const unpin = noRow ? { unpinContents: true, unpinPaneIds: browserPaneIdsOfFolders(folders, closedTabs) } : undefined;
      for (const folder of folders) {
        const result = await topicsApi.bulkArchive(folder, true, { ...unpin, root: projectPath, ...(folder === projectPath ? { remember } : {}) });
        // Reconcile with server response
        setBuckets(prev => upsertTopics(prev, result.topics));
      }
      return {};
    } catch (err) {
      console.error('Failed to archive project:', err);
      // Rollback optimistic update
      setBuckets(prev => flip(prev, closing, false));
      await (undoRow as (() => Promise<void>) | null)?.().catch((e) => console.error('Failed to put the project row back:', e));
      return false;
    }
  }, [bucketsRef]);

  const linkTopics = useCallback(async (id: string, targetId: string): Promise<boolean> => {
    try {
      setError(null);
      await topicsApi.link(id, { targetId });
      await loadTopics();
      return true;
    } catch (err) {
      console.error('Failed to link topics:', err);
      setError(err instanceof Error ? err.message : tNow('topics.linkFailed'));
      return false;
    }
  }, [loadTopics]);

  const unlinkTopics = useCallback(async (id: string, targetId: string): Promise<boolean> => {
    try {
      setError(null);
      await topicsApi.unlink(id, targetId);
      await loadTopics();
      return true;
    } catch (err) {
      console.error('Failed to unlink topics:', err);
      setError(err instanceof Error ? err.message : tNow('topics.unlinkFailed'));
      return false;
    }
  }, [loadTopics]);

  // Persist the half that changed - and only that one - whenever the buckets
  // change. The identity of an untouched half is what tells them apart: a
  // rename of a live chat never serialises 1,535 archived rows to find out
  // they were the same.
  const persistedRef = useRef<TopicBuckets | null>(null);
  useEffect(() => {
    if (persistedRef.current === null) dropLegacyArchivedCache();
    persistBuckets(persistedRef.current, buckets, liveCacheWriter, knownRef.current.live);
    persistedRef.current = buckets;
  }, [buckets]);

  // Apply a topic update from WebSocket (cross-window sync). The flag decides
  // the half: a `topic:archived` for a chat closed elsewhere moves it over. News of
  // a closed chat this window does not hold is nobody's: it is not taken in.
  const applyTopicFromWS = useCallback((topic: Topic) => {
    if (!topic.archived) reopenedOnServer(topic.id);
    whenArrivalsOpen(() => {
      const announced = announcedRef.current;
      announced.last.set(topic.id, ++announced.count);
      lookupRef.current.gone.delete(topic.id);
      lookupRef.current.gone.delete(topic.sessionKey);
      const needed = neededTopics();
      const wanted = !topic.archived || knownRef.current.archived || needed.has(topic.id) || needed.has(topic.sessionKey);
      setBuckets(prev => (wanted || topic.id in prev.live || topic.id in prev.archived ? upsertTopics(prev, [topic]) : prev));
    });
  }, []);

  // A chat deleted for good, in this window or another one.
  const dropTopic = useCallback((id: string) => {
    setBuckets(prev => removeTopic(prev, id));
  }, []);

  useEffect(() => {
    loadTopics();
  }, [loadTopics]);

  return {
    topics,
    workspaceProjects,
    worktreeRoots,
    loading,
    error,
    loadTopics,
    createTopic,
    updateTopic,
    archiveTopic,
    archiveProject,
    applyTopicFromWS,
    dropTopic,
    linkTopics,
    unlinkTopics,
    ensureTopic,
  };
}
