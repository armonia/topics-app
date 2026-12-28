import { createContext, useContext } from 'react';

/** Inside a detail's own row the box is only its content: the row already has the frame and the name. */
export const InsideRow = createContext(false);

export const useInsideRow = (): boolean => useContext(InsideRow);
