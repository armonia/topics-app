import { useEffect, useState } from 'react';
import type { WSMessage } from '../../types';

/** What only the wire knows of a running turn: how its stream goes, and what its next call will cost. */
export interface TurnPulse {
  slow: boolean;
  /** The provider failed for a moment and is about to be asked again. */
  retry: { attempt: number; maxAttempts: number } | null;
  /** Model calls of this turn so far, and the size of the last one's prompt. */
  calls: number;
  context: number;
}

const QUIET: TurnPulse = { slow: false, retry: null, calls: 0, context: 0 };

export function useTurnPulse(sessionKey: string, since: number | undefined, onMessage?: (handler: (msg: WSMessage) => void) => () => void): TurnPulse {
  const [pulse, setPulse] = useState(QUIET);
  // Another turn starts its own count. In render, or one frame would show the last turn's.
  const [turn, setTurn] = useState(since);
  if (turn !== since) {
    setTurn(since);
    setPulse(QUIET);
  }
  useEffect(() => {
    if (!onMessage) return;
    return onMessage((msg) => {
      if (!('sessionKey' in msg) || msg.sessionKey !== sessionKey) return;
      switch (msg.type) {
        case 'stream:slow': setPulse((p) => ({ ...p, slow: true })); break;
        case 'stream:resumed': setPulse((p) => ({ ...p, slow: false, retry: null })); break;
        case 'stream:retry': setPulse((p) => ({ ...p, retry: { attempt: msg.attempt, maxAttempts: msg.maxAttempts } })); break;
        case 'stream:usage': setPulse((p) => ({ ...p, calls: msg.calls ?? 0 })); break;
        case 'stream:context': setPulse((p) => ({ ...p, context: msg.usage?.used ?? 0 })); break;
      }
    });
  }, [onMessage, sessionKey]);
  return pulse;
}
