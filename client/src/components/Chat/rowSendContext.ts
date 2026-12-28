import { createContext, type RefObject } from 'react';

/** The pane's "send this as my message", for a control inside a transcript row. A ref, so the value never changes. */
export const RowSendContext = createContext<RefObject<((text: string) => Promise<unknown>) | null> | null>(null);
