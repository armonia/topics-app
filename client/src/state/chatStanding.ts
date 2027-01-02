/**
 * HOW A CHAT STANDS, in one of four words (CHAT-WORK-02): it needs you, it goes
 * on by itself, it is finished, it stopped. Read from the server's verdict
 * (`shared/close-state.ts`), never from the text of a message.
 */
import type { CloseState, CloseWait, CloseWaitKind } from '../../../shared/close-state';

export type StandingKind = 'needsYou' | 'onItsOwn' | 'finished' | 'stopped';
export interface Standing { kind: StandingKind; waits: readonly CloseWait[] }

/** Only the person can end these. */
const YOURS: ReadonlySet<CloseWaitKind> = new Set(['question', 'person']);
/** These end without the person and wake the chat. */
const SETTLES: ReadonlySet<CloseWaitKind> = new Set(['parent', 'pr', 'card', 'time', 'mail', 'local', 'job']);

/**
 * `busy`: agents or waits of this chat are going right now, as the server lists
 * them. Whatever was last said, a chat with work going is not finished nor stopped.
 * `questionInView`: the question it waits on is whole on screen.
 * `null`: nothing worth a row, no verdict (a chat the board closes), or a turn open, which has its own line.
 */
export function standingOf(state: CloseState | null | undefined, turnOpen: boolean, busy = false, questionInView = false): Standing | null {
  if (!state) return null;
  // What only the person can end is said first, whoever else is at work.
  // A question the person is looking at is not told a second time.
  const waits = questionInView ? state.waits.filter((w) => w.kind !== 'question') : state.waits;
  const yours = waits.filter((w) => YOURS.has(w.kind));
  if (yours.length) return { kind: 'needsYou', waits: yours };
  if (turnOpen) return null;
  const settling = waits.filter((w) => SETTLES.has(w.kind));
  if (busy || state.phase === 'working') return { kind: 'onItsOwn', waits: settling };
  if (state.phase === 'closable') return { kind: 'finished', waits: [] };
  // Nobody said whether it is over and nothing is going: that is no news, so it is not said.
  if (state.phase === 'undeclared') return null;
  if (!waits.length) return null;
  // An open goal, a turn cut short, words nobody can check: nothing will wake this chat.
  return settling.length ? { kind: 'onItsOwn', waits: settling } : { kind: 'stopped', waits };
}
