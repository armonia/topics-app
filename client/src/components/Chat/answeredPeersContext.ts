/** The sessions whose messages opened the turn being drawn: a message it sends back to one of them is a reply (`answeredPeers`). */
import { createContext } from 'react';

export const AnsweredPeersContext = createContext<readonly string[]>([]);
