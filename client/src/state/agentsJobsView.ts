/**
 * Who works, waits and has finished, from every engine: the reads and the one
 * view that «Agents and jobs» and the «Now» of Agents both draw.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTopics, useTerminalSessions } from '../contexts/TopicsContext';
import { agentsJobs, type AgentsJobsView } from '../lib/agentsJobs';
import { exchangeRateOf } from '../lib/hubUsage';
import { readJson } from '../lib/readJson';
import { attentionOf, terminalSubject, topicSubject, useAttentionRows } from './attention';
import { startVisibleInterval } from './documentVisibility';
import { useHubEverRead } from './hubLive';
import { useActiveAgentRows } from './signals';
import { useSharedNow } from './useSharedNow';

/** Hub polls must never be answered from the HTTP cache. */
const NO_STORE: RequestInit = { cache: 'no-store' };
const POLL_MS = 15_000;
/** The automations are read one round in four: once a minute. */
const AUTOMATIONS_EVERY = 4;
interface HubReads {
  queue: unknown;
  diary: unknown;
  proxy: unknown;
  automations: unknown;
  /** The hub's board and live agents: who works outside Topics. */
  board: unknown;
  live: unknown;
  /** The proxy's dollar to euro rate, for a session's cost. */
  rate: number;
  /** reading: nothing answered yet; ok: the hub answered; down: it did not. */
  state: 'reading' | 'ok' | 'down';
  /** The hub's last answer, kept on screen while it is silent. */
  okAt: number | null;
  /** The first read the hub did not answer, since it last did. */
  downSince: number | null;
}

/**
 * The hub's queue, diary and automations and the proxy's sessions, while the
 * level is open. The automations answer last (their first read after a cold
 * start takes seconds): they arrive on their own and never hold the rest. They
 * weigh most of a megabyte, so they are read once a minute, not every round.
 */
function useHubJobs(enabled: boolean): HubReads & { reread: () => void } {
  const [reads, setReads] = useState<HubReads>({ queue: null, diary: null, proxy: null, automations: null, board: null, live: null, rate: exchangeRateOf(null), state: 'reading', okAt: null, downSince: null });
  const alive = useRef(true);
  const round = useRef(0);
  const read = useCallback(async (force = false) => {
    const first = round.current === 0;
    if (force || round.current++ % AUTOMATIONS_EVERY === 0) {
      void readJson('/api/hub/automations', NO_STORE).then((automations) => {
        if (alive.current && automations !== null) setReads((r) => ({ ...r, automations }));
      });
    }
    if (first) {
      void readJson('/api/switchboard/settings', NO_STORE).then((settings) => {
        if (alive.current && settings !== null) setReads((r) => ({ ...r, rate: exchangeRateOf(settings) }));
      });
    }
    const [queue, diary, proxy, board, live] = await Promise.all([
      readJson('/api/hub/queue', NO_STORE),
      readJson('/api/hub/diario?days=2', NO_STORE),
      readJson('/api/switchboard/sessions', NO_STORE),
      readJson('/api/hub/board', NO_STORE),
      readJson('/api/hub/live', NO_STORE),
    ]);
    if (!alive.current) return;
    if (queue !== null || diary !== null) {
      setReads((r) => ({ ...r, queue, diary, proxy, board, live, state: 'ok', okAt: Date.now(), downSince: null }));
    } else {
      setReads((r) => ({ ...r, state: 'down', downSince: r.downSince ?? Date.now() }));
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    if (!enabled) return () => { alive.current = false; };
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount, then polling: the state is set after the fetch resolves
    void read();
    const stop = startVisibleInterval(() => { void read(); }, POLL_MS);
    return () => { alive.current = false; stop(); };
  }, [enabled, read]);
  return { ...reads, reread: () => { void read(true); } };
}

export function useAgentsJobsView() {
  const now = useSharedNow();
  const hubPresent = useHubEverRead();
  const hub = useHubJobs(hubPresent);
  const topicsById = useTopics();
  const rows = useActiveAgentRows(useTerminalSessions(), topicsById);
  const attention = useAttentionRows();
  // What a row waiting on you asks, and since when it works, waits or finished: the attention
  // store has it, one line. A chat's project is its folder: its icon and its name.
  const topics = useMemo(() => {
    const withState = (r: (typeof rows.working)[number]) => {
      const a = attentionOf(attention, r.kind === 'topic' ? topicSubject(r.id) : terminalSubject(r.id));
      const t = r.kind === 'topic' ? topicsById[r.id] : undefined;
      return { ...r, question: a.detail, since: a.since || null, projectPath: t && !t.standalone ? t.projectPath ?? null : null };
    };
    return { working: rows.working.map(withState), awaitingInput: rows.awaitingInput.map(withState), finished: rows.finished.map(withState) };
  }, [rows, attention, topicsById]);
  const view: AgentsJobsView = useMemo(
    () => agentsJobs({ topics, queue: hub.queue, diary: hub.diary, proxy: hub.proxy, automations: hub.automations, board: hub.board, live: hub.live, now }),
    [topics, hub.queue, hub.diary, hub.proxy, hub.automations, hub.board, hub.live, now],
  );
  return { view, hub, hubPresent, topics };
}
