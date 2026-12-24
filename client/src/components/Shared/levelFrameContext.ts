/**
 * What a panel offers to the levels opened from its rows (`LevelFrame`). A
 * module of its own: a component file that also exports a context loses fast
 * refresh.
 */
import { createContext } from 'react';
import type { MenuWidth } from '../../lib/popoverStyles';

export interface LevelHostFrame {
  /** The panel's width role: a level keeps it unless it is of another kind. */
  width: MenuWidth;
  /** Where a level that steps INSIDE the panel is drawn. Null before mount. */
  slot: HTMLElement | null;
  /** This panel and those it was opened from. A press on another of their rows
   *  is a choice made there, not a press outside that only closes the level. */
  hosts: ReadonlyArray<{ readonly current: HTMLElement | null }>;
  /** The panel's own rows make way for the level of `token`. */
  enter: (token: object) => void;
  leave: (token: object) => void;
}

export const LevelFrameContext = createContext<LevelHostFrame>({
  width: 'menu', slot: null, hosts: [], enter: () => {}, leave: () => {},
});

/** On what a level has replaced: still mounted, out of reach of the arrows. */
export const LEVEL_COVERED_ATTR = 'data-level-covered';

/** True inside a level drawn in place of its host: its own header is the way back. */
export const LevelInsideContext = createContext(false);
