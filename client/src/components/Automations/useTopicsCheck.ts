/**
 * The server's self-check of Topics, read when a page opens and every minute
 * after (the round itself runs every 5 minutes).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadSource, ReadState } from '../../lib/readState';
import { apiFetch } from '../../lib/shell/net';
import type { RoundState, Voice } from '../../../../shared/topics-check';

export interface Cures { investigated: string[]; capped: string[]; notes: string[] }

/** The daily reading as the server stores it: colour and reason codes, the words are ours (`auto.check.daily.*`). */
export interface Daily {
  day: string; old: boolean; color: 'green' | 'red' | 'unread';
  reason: 'reading' | 'interrupted' | 'unreachable' | 'unreadable' | null;
  line: string; cardId: string | null; cardNote: 'capped' | 'failed' | null;
}

const READ_EVERY_MS = 60_000;

export interface TopicsCheck {
  voices: Voice[];
  round: { state: RoundState; ageMin: number | null };
  daily: Daily | null;
  cures: Cures;
  red: number;
  state: RoundState | 'red' | 'green';
}

/** `check` is null until the round was read once; `source` says whether the last read worked. */
export function useTopicsCheck(): { check: TopicsCheck | null; source: ReadSource } {
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [round, setRound] = useState<{ state: RoundState; ageMin: number | null }>({ state: 'waiting', ageMin: null });
  const [daily, setDaily] = useState<Daily | null>(null);
  const [cures, setCures] = useState<Cures>({ investigated: [], capped: [], notes: [] });

  const [readState, setReadState] = useState<ReadState>('reading');
  const alive = useRef(true);

  const read = useCallback(async () => {
    try {
      const r = await apiFetch('/api/topics-check');
      const body = (await r.json()) as { voices?: Voice[]; state?: RoundState; ageMin?: number | null; cures?: Partial<Cures>; daily?: Daily | null };
      if (!alive.current) return;
      if (!r.ok || !Array.isArray(body.voices)) { setReadState('failed'); return; }
      setVoices(body.voices);
      setDaily(body.daily ?? null);
      setCures({ investigated: body.cures?.investigated ?? [], capped: body.cures?.capped ?? [], notes: body.cures?.notes ?? [] });
      setRound({ state: body.state ?? 'live', ageMin: body.ageMin ?? null });
      setReadState('ok');
    } catch {
      // The row keeps what it last read.
      if (alive.current) setReadState('failed');
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount, then polling: the state is set after the fetch resolves
    void read();
    const id = setInterval(() => void read(), READ_EVERY_MS);
    return () => { alive.current = false; clearInterval(id); };
  }, [read]);

  const source = { state: readState, reread: read };
  if (!voices) return { check: null, source };
  const red = voices.filter((v) => v.red).length;
  // A check that has not run, or has stopped, is never shown green.
  const state = round.state !== 'live' ? round.state : red > 0 ? 'red' : 'green';
  return { check: { voices, round, daily, cures, red, state }, source };
}
