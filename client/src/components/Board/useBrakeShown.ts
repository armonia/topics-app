import { useLayoutMobile } from '../../hooks/useMobile';
import { useDispatchBrakes } from '../../state/dispatchBrakes';
import { holdingBrakes } from './brakeText';

/** Whether «Frenato» (`BrakeChip`) is on the board's bar: its room is kept before the commands take theirs. */
export function useBrakeShown(): boolean {
  const state = useDispatchBrakes();
  const mobile = useLayoutMobile();
  return holdingBrakes(state).length > 0 || (mobile && !!state.spend);
}
