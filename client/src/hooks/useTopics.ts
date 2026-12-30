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
  vanishedFrom,
  type BucketsKnown,
  type TopicBuckets,
} from './topicBuckets';
import { hydrateTopicPreviews } from '../state/topicPreviews';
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
 * the boot list and `topics-cache`; the archived ones - 1,535 of 1,554 on the
 * workspace this was measured on - come later, in idle or when a surface asks,
 * and are not cached at all.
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

export function useTopics() {
  const [buckets, setBuckets] = useState<TopicBuckets>(getInitialBuckets);
  const bucketsRef = useRefMirror(buckets);
  /** Which halves the server has answered for at least once (see persistBuckets). */
  const knownRef = useRef<BucketsKnown>({ live: false, archived: false });
  const archivedLoadRef = useRef<Promise<void> | null>(null);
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

  /**
   * ONE topic, from the map or from the server. The map is the live list plus
   * whatever of the archive has arrived; a link, a notification or a tab can
   * name a closed chat before that, and `GET /api/topics/:id` answers for any
   * one of them. `reopen` is the 2-state model's "open": an archived topic is
   * unarchived on the server BEFORE it enters the map, so the validation that
   * evicts archived tabs never sees it archived. `null` when the topic is
   * gone (404) or the server did not answer.
   */
  const ensureTopic = useCallback(async (id: string, opts?: { reopen?: boolean }): Promise<Topic | null> => {
    const known = bucketsRef.current.live[id] ?? bucketsRef.current.archived[id];
    if (known) return known;
    try {
      let topic = toListShape(await topicsApi.get(id));
      if (opts?.reopen && topic.archived) topic = toListShape(await topicsApi.archive(id, false));
      setBuckets(prev => upsertTopics(prev, [topic]));
      return topic;
    } catch (err) {
      console.warn(`Topic ${id} could not be resolved:`, err);
      return null;
    }
  }, [bucketsRef]);

  /**
   * The archive, once. Deduplicated: every surface that needs the archived
   * topics (the sidebar's archived section, the search palette, the idle load
   * after boot) calls this and the first call is the only request.
   *
   * Their SUBLINES come from here too. `/api/topics/previews` no longer
   * carries the archive at boot, and an archived row draws the same preview an
   * open one draws: this is the one place that knows the archive is being
   * asked for, so the previews follow the rows instead of needing a second
   * rule about when the archived section opens.
   */
  const ensureArchivedTopics = useCallback((): Promise<void> => {
    if (knownRef.current.archived) return Promise.resolve();
    if (archivedLoadRef.current) return archivedLoadRef.current;
    const load = (async () => {
      try {
        const asked = announcedRef.current.count;
        const data = await topicsApi.getArchived();
        knownRef.current.archived = true;
        const newer = announcedSince(announcedRef.current, asked);
        setBuckets(prev => keepAnnounced(replaceArchived(prev, data.topics), prev, newer));
        // The whole topic set is known now: a history whose topic is not in it
        // belongs to a deleted topic (see `browserHistoryPrune.ts`).
        pruneBrowserHistory(new Set([...Object.keys(bucketsRef.current.live), ...Object.keys(data.topics)]));
        // Best-effort and after the rows: a preview that does not arrive
        // leaves a mute subline, a list that does not arrive leaves no row.
        void hydrateTopicPreviews({ archived: true });
      } catch (err) {
        console.error('Failed to load archived topics:', err);
        // ONCE ONLY, AND THAT ONCE WENT BADLY.
        //
        // `knownRef.archived` stays false, so whoever ASKS for the archive
        // (the sidebar's archived section, the search palette) retries by
        // itself. But the boot load is nobody's question: it comes from
        // `loadTopics` behind `archiveScheduledRef`, which was raised for good
        // on the first attempt. Lowering it here is what makes the round
        // repeatable, and what repeats it is `loadTopics` - the mount, and
        // every return of the socket (`useReconnectCatchUp`).
        //
        // ON THE SOCKET'S RETURN, NEVER ON A TIMER: this list weighs a
        // measured 872 KB (1,535 archived rows out of 1,554), and it is the
        // load the first frame was deliberately moved away from. A poll would
        // put it back on the boot through the service entrance.
        archiveScheduledRef.current = false;
      } finally {
        archivedLoadRef.current = null;
      }
    })();
    archivedLoadRef.current = load;
    return load;
  }, [bucketsRef]);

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
      // A live topic that is in neither half of the fresh list was archived on
      // another device while this one was disconnected, or deleted. Asked for
      // one by one - usually none - only once the archive is loaded: before
      // that the archive load itself brings them.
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
      for (const id of vanished) void ensureTopic(id);
      if (data.worktreeRoots) setWorktreeRoots(data.worktreeRoots);
      if (data.workspaceProjects) {
        setWorkspaceProjects(data.workspaceProjects);
        workspaceProjectsCacheWriter.write(() => JSON.stringify(data.workspaceProjects));
      }
      // The archive comes AFTER the first frame, not with it: this is the
      // boot path and every WS reconnect, and 99% of the rows are archived.
      if (!archiveScheduledRef.current) {
        archiveScheduledRef.current = true;
        whenIdle(() => { void ensureArchivedTopics(); });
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
  }, [bucketsRef, ensureTopic, ensureArchivedTopics]);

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

  const archiveTopic = useCallback(async (id: string, archived: boolean = true): Promise<boolean> => {
    // The flag flip moves the topic from one half to the other: `upsertTopics`
    // reads the flag and does the move, optimistic and reconciled alike.
    const flip = (prev: TopicBuckets, to: boolean): TopicBuckets => {
      const topic = prev.live[id] ?? prev.archived[id];
      if (!topic) return prev;
      return upsertTopics(prev, [{ ...topic, archived: to, updatedAt: new Date().toISOString() }]);
    };
    try {
      setError(null);
      // The row leaves the column with this flip: its exit is recorded first,
      // while it is still on screen (lib/rowExit).
      if (archived) markRowLeaving(topicRowExitKey(id));
      // Optimistic update: immediately set archived flag to prevent count flash
      setBuckets(prev => flip(prev, archived));
      const topic = await topicsApi.archive(id, archived);
      // Reconcile with server response
      setBuckets(prev => upsertTopics(prev, [topic]));
      return true;
    } catch (err) {
      console.error('Failed to archive topic:', err);
      // Rollback optimistic update on failure
      setBuckets(prev => flip(prev, !archived));
      setError(err instanceof Error ? err.message : tNow('topics.archiveFailed'));
      return false;
    }
  }, []);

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
  // the half: a `topic:archived` for a chat closed elsewhere moves it over.
  const applyTopicFromWS = useCallback((topic: Topic) => {
    whenArrivalsOpen(() => {
      const announced = announcedRef.current;
      announced.last.set(topic.id, ++announced.count);
      setBuckets(prev => upsertTopics(prev, [topic]));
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
    ensureArchivedTopics,
  };
}
