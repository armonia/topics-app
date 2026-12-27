/** The calls of the answer being drawn that reply to another session (`replyCalls`). */
import { createContext } from 'react';

export const ReplyCallsContext = createContext<string | undefined>(undefined);
