/**
 * THE BRAKE ON THE SIDEBAR'S BOARD TILE (HUBBR-20): the board's chip
 * seen from outside the board, so a held queue shows without opening it.
 * Present only while a provider's wall holds at least one Todo card; the 24h
 * spend cap is not named here (see "In progress" column gauge instead).
 */
import { CirclePause } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useDispatchBrakes } from '../../state/dispatchBrakes';
import { providerHoldLabel } from '../../../../shared/provider-hold';
import { holdingBrakes } from '../Board/brakeText';
import { TileCount } from './TileCount';

export function BoardBrakeTag({ className }: { className: string }) {
  const tr = useT();
  const state = useDispatchBrakes();
  const holding = holdingBrakes(state);
  if (holding.length === 0) return null;
  const who = holding.map((b) => providerHoldLabel(b.provider)).join(' + ');
  return (
    <TileCount tone="wait" testId="sidebar-board-brake" title={tr('sidebar.board.brakeTitle', { n: state.held.size, who })} className={className}>
      <CirclePause className="h-2.75 w-2.75" aria-hidden="true" />
      <span className="sr-only">{tr('sidebar.board.brake')}</span>
    </TileCount>
  );
}
