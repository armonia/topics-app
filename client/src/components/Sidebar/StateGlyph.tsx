import { FACT_SIGNALS, fillsRow, type RowState } from '../../lib/rowState';
import { FactSign } from '../Shared/FactSign';

/** The sign of a row's state at its head (`FACT_SIGNALS`): a shape beside the hue. Its words are the sign's after the name (`StateSign`). */
export function StateGlyph({ state, going, on }: { state: RowState; going?: boolean; /** What kind of thing it waits for. */ on?: string }) {
  return <FactSign state={state} going={going} size={13} data-testid="row-lead-sign" data-state={state} data-going={going ? 'true' : undefined} data-waiting-on={state === 'waiting' ? on : undefined} className={fillsRow(state) ? undefined : FACT_SIGNALS[state].ink} />;
}
