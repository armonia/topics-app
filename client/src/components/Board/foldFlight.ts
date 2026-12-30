/**
 * Folding and unfolding with the cards travelling: a group that opens turns its
 * squares into rows with the same flight the zoom uses. The board provides it
 * (`useZoomFlight`); anywhere else the change just happens.
 */
import { createContext, useContext } from 'react';

export type FoldFlight = (change: () => void) => void;
export const FoldFlightContext = createContext<FoldFlight>((change) => change());
export const useFoldFlight = (): FoldFlight => useContext(FoldFlightContext);
