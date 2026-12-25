/** Whether a board keeps the cards of its goals inside them (the default) or shows every card. Per board, on this device. */
import { useState } from 'react';

const KEY = 'topics.board.goalsGathered';

export function useGoalGathering(boardId: string): [boolean, (next: boolean) => void] {
  const key = `${KEY}:${boardId}`;
  const read = () => { try { return localStorage.getItem(key) !== '0'; } catch { return true; } };
  const [state, setState] = useState(() => ({ key, value: read() }));
  if (state.key !== key) setState({ key, value: read() });
  const set = (value: boolean) => {
    setState({ key, value });
    try { localStorage.setItem(key, value ? '1' : '0'); } catch { /* private window: the choice lasts until reload */ }
  };
  return [state.value, set];
}
