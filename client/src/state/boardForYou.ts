/**
 * Which boards are showing «Per te» right now. The title says a board's three numbers, and over «Per te» they said
 * again what its own tabs and the Board button already say.
 */
import { useEffect, useSyncExternalStore } from 'react';

const shown = new Map<string, number>();
const listeners = new Set<() => void>();
const tell = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** `board`: the project id, or `all` for the general board. */
export function useShowsForYou(board: string, showing: boolean): void {
  useEffect(() => {
    if (!showing) return;
    shown.set(board, (shown.get(board) ?? 0) + 1);
    tell();
    return () => {
      const left = (shown.get(board) ?? 1) - 1;
      if (left > 0) shown.set(board, left); else shown.delete(board);
      tell();
    };
  }, [board, showing]);
}

export function useBoardInForYou(board: string | null): boolean {
  const read = () => !!board && shown.has(board);
  return useSyncExternalStore(subscribe, read, read);
}

/** Is any board showing «Per te»? On a phone the notice is then a sign on the title row, not a bar over the list. */
export function useForYouShown(): boolean {
  const read = () => shown.size > 0;
  return useSyncExternalStore(subscribe, read, read);
}
