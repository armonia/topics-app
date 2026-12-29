import { createContext } from 'react';

/** Where the cell's title row takes the commands of the page in front (`TitleCommands`); null without that row. */
export const TitleCommandsSlot = createContext<HTMLElement | null>(null);
