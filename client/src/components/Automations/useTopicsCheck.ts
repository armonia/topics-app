/**
 * The server's self-check of Topics, read when a page opens and every minute
 * after (the round itself runs every 5 minutes).
 */
import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/shell/net';

export interface Voice { id: 'cards' | 'seats' | 'proofs'; red: boolean; hoursLost: number; detail: string; cause: string | null }

export interface Cures { investigated: string[]; capped: string[]; notes: string[] }

export type RoundState = 'waiting' | 'stale' | 'live';

/** The daily reading as the server stores it: colour and reason codes, the words are ours (`auto.check.daily.*`). */
export interface Daily {
  day: string; old: boolean; color: 'green' | 'red' | 'unread';
  reason: 'reading' | 'interrupted' | 'unreachable' | 'unreadable' | null;
  line: string; cardId: string | null; cardNote: 'capped' | 'failed' | null;
}

const READ_EVERY_MS = 60_000;

export function useTopicsCheck() {
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [round, setRound] = useState<{ state: RoundState; ageMin: number | null }>({ state: 'waiting', ageMin: null });
  const [daily, setDaily] = useState<Daily | null>(null);
  const [cures, setCures] = useState<Cures>({ investigated: [], capped: [], notes: [] });

  useEffect(() => {
    let alive = true;
    const read = async () => {
      try {
        const r = await apiFetch('/api/topics-check');
        const body = (await r.json()) as { voices?: Voice[]; state?: RoundState; ageMin?: number | null; cures?: Partial<Cures>; daily?: Daily | null };
        if (alive && r.ok && Array.isArray(body.voices)) {
          setVoices(body.voices);
          setDaily(body.daily ?? null);
          setCures({ investigated: body.cures?.investigated ?? [], capped: body.cures?.capped ?? [], notes: body.cures?.notes ?? [] });
          setRound({ state: body.state ?? 'live', ageMin: body.ageMin ?? null });
        }
      } catch { /* the row keeps what it last read */ }
    };
    void read();
    const id = setInterval(() => void read(), READ_EVERY_MS);
    return () => { alive = false; clearInterval(id); };
  }, []);

  if (!voices) return null;
  const red = voices.filter((v) => v.red).length;
  // A check that has not run, or has stopped, is never shown green.
  const state = round.state !== 'live' ? round.state : red > 0 ? 'red' : 'green';
  return { voices, round, daily, cures, red, state } as const;
}

export type TopicsCheck = NonNullable<ReturnType<typeof useTopicsCheck>>;
