/**
 * The channel bridge's activity for the last 7 days, read once per mount from
 * `/api/agent-channels/activity`: counts per agent and channel, and the
 * newest turns behind them (title, state). Shared by the overview list and
 * the agent page so both read the same numbers.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadSource, ReadState } from '../../lib/readState';
import { apiFetch } from '../../lib/shell/net';

/** Counts per agent and channel. Turns carry no cost or timing, so none is here. */
export interface ActivityRow { agent: string; channel: string; handled: number; failed: number; quota: number; merged: number; lastError: string | null }

export interface ActivityTurn {
  agent: string; channel: string; chat: string | null; title: string | null;
  state: 'working' | 'failed' | 'done'; created: number; error: string | null;
  /** The start of the message received, and who wrote it; absent on an older server. */
  text?: string | null; sender?: string | null;
}

export interface AgentActivity { rows: ActivityRow[]; turns: ActivityTurn[] }

const EMPTY: AgentActivity = { rows: [], turns: [] };

export function useAgentActivity(): { activity: AgentActivity; source: ReadSource } {
  const [activity, setActivity] = useState<AgentActivity>(EMPTY);
  const [state, setState] = useState<ReadState>('reading');
  const alive = useRef(true);
  const read = useCallback(async () => {
    const body = await apiFetch('/api/agent-channels/activity', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() as Promise<Partial<AgentActivity> | null> : null))
      .catch(() => null);
    if (!alive.current) return;
    if (body) setActivity({ rows: body.rows ?? [], turns: body.turns ?? [] });
    setState(body ? 'ok' : 'failed');
  }, []);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves
    void read();
    return () => { alive.current = false; };
  }, [read]);
  const reread = useCallback(() => { setState('reading'); return read(); }, [read]);
  return { activity, source: { state, reread } };
}
