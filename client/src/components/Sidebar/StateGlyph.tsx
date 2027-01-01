import { FACT_SIGNALS, fillsRow, type RowState } from '../../lib/rowState';
import { FactSign } from '../Shared/FactSign';

/** The sign of a row's state at its head (`FACT_SIGNALS`): a shape beside the hue. Its words are the second line's, or `WaitSign`'s. */
export function StateGlyph({ state, going }: { state: RowState; going?: boolean }) {
  return <FactSign state={state} going={going} size={13} data-testid="row-lead-sign" data-state={state} data-going={going ? 'true' : undefined} className={fillsRow(state) ? undefined : FACT_SIGNALS[state].ink} />;
}
