import { createElement } from 'react';
import type { LucideProps } from 'lucide-react';
import { signOf, type RowState } from '../../lib/rowState';

/** The sign of a fact, straight from the one table (`FACT_SIGNALS`); nothing for a fact that has none. */
export function FactSign({ state, going, ...rest }: { state: RowState; going?: boolean } & LucideProps & { [data: `data-${string}`]: string | undefined }) {
  const sign = signOf(state, going);
  return sign && createElement(sign, { 'aria-hidden': true, ...rest });
}
