/**
 * THE WIDTH ROLE OF THE PANEL A ROW LIVES IN, so the level it opens is as wide
 * as its host without naming a number. Every panel that can host a level
 * publishes its own role; a level republishes the one it was given.
 */
import { createContext } from 'react';
import type { MenuWidth } from '../../lib/popoverStyles';

export const MenuWidthContext = createContext<MenuWidth>('menu');
