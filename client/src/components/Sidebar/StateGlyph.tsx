import { FACT_SIGNALS, fillsRow, signOf, type RowState } from '../../lib/rowState';

/** The sign of a row's state at its head (`FACT_SIGNALS`): a shape beside the hue. Its words are the sign's after the name (`StateSign`). */
export function StateGlyph({ state, going }: { state: RowState; going?: boolean }) {
  const Sign = signOf(state, going);
  return Sign && <Sign size={13} aria-hidden="true" data-testid="row-lead-sign" data-state={state} data-going={going || undefined} className={fillsRow(state) ? undefined : FACT_SIGNALS[state].ink} />;
}
