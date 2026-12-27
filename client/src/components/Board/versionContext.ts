/**
 * Which version each card belongs to, for the board of every project: there the
 * columns mix projects and a card has to say its own. Empty by default, so a
 * card drawn anywhere else (or in a project with no versions) says nothing.
 */
import { createContext, useContext } from 'react';

const NONE: ReadonlyMap<string, string> = new Map();

/**
 * Re-reads the board after a link was changed from a card: the server announces
 * only the card it wrote, and the «after» row lives on the other end.
 */
export const ChainChangedContext = createContext<() => void>(() => {});

export const VersionContext = createContext<ReadonlyMap<string, string>>(NONE);

export function useVersionOf(taskId: string): string | undefined {
  return useContext(VersionContext).get(taskId);
}
