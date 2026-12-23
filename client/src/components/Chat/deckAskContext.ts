import { createContext } from 'react';

/** Id of the ask the questions deck is drawing in this chat; its transcript row only points to the deck. */
export const DeckAskContext = createContext<string | null>(null);
