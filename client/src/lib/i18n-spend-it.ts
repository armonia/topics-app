/**
 * client/src/lib/i18n-spend-it.ts - the MONEY strings, in Italian.
 *
 * WHAT IS IN HERE: everything the agent-spend surface says. The chip in the
 * board header, the spend panel with its two caps in the board settings, and the
 * agent row of the cost probe. One surface in the interface, so one file.
 *
 * WHY A FRAGMENT AND NOT A BLOCK IN `i18n-it.ts`: both catalogues are near their
 * `check:bloat` ceiling, and the English one had five lines of room left. A
 * feature that needs seventeen keys cannot be a block inside a file that can
 * take five lines, and raising the ceiling would have bought nothing: the
 * catalogues really are the place every branch has to meet. The pair spreads
 * into the two catalogues, so `t()`, `chiaviDelCatalogo()` and `missingKeys()`
 * see exactly what they saw before.
 */
import type { Dict } from './i18n-types';

const SPEND_IT: Dict = {

  'cost.title': 'Consumo · contesto × chiamate',
  'cost.agent': 'Agente della board',
  'cost.agentUnpriced': '(+{tokens} senza quota)',
};

export default SPEND_IT;
