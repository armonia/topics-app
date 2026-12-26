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
  'board.spend.title': 'Consumo degli agenti',
  'board.spend.window': '{amount} nelle ultime 24h',
  'board.spend.total': '{amount} in tutto',
  'board.spend.unpriced': '{tokens} token di modelli senza quota nota: non sono in questa cifra.',
  'board.spend.capTask': 'Tetto per card (% della settimana)',
  'board.spend.capDay': 'Tetto per macchina, 24h (% della settimana)',
  'board.spend.capNone': 'nessuno',
  'board.spend.capOn': 'attivo',
  'board.spend.capClear': 'Togli',
  'board.spend.noHistory': 'Manca lo storico della quota: un tetto attivo si può togliere, uno nuovo no.',
  'board.spend.unknownPayment': 'Non so ancora come paga questa macchina, se con un abbonamento o a consumo: finché non si sa, un tetto nuovo non si può mettere. Uno attivo si può togliere.',
  'board.spend.capTaskDollars': 'Tetto per card (dollari)',
  'board.spend.capDayDollars': 'Tetto per macchina, 24h (dollari)',
  'board.spend.unpricedDollars': '{tokens} token di modelli senza prezzo noto: non sono in questa cifra.',
  'board.spend.mixed': 'Questa macchina ha anche un motore a consumo: il tetto in quota ferma anche i suoi lavori.',
  'board.spend.mixedTask': 'Per i lavori a consumo lo stesso tetto vale {task} per card.',
  'board.spend.mixedDay': 'Per i lavori a consumo lo stesso tetto vale {day} in 24h.',
  'board.spend.mixedBoth': 'Per i lavori a consumo gli stessi tetti valgono {task} per card e {day} in 24h.',
  'board.spend.mixedNoHistory': 'Questa macchina ha un abbonamento e un motore a consumo. Il tetto è in dollari finché manca lo storico della quota, e ferma i lavori di tutti e due.',
  'board.spend.usedDay': 'Usato il {pct}% del tetto giornaliero.',
  'board.spend.overDayPlain': 'Tetto giornaliero superato: il turno successivo non parte.',
  'board.spend.capTaskNotePlain': 'Una card che arriva al suo tetto non fa partire il turno successivo, e lo scrive nel suo thread.',
  'board.spend.overDay': 'Tetto giornaliero superato ({spent} su {cap}): il turno successivo non parte.',
  'board.spend.leftDay': 'Restano {amount} prima del tetto giornaliero.',
  'board.spend.capTaskNote': 'Una card che arriva a {cap} non fa partire il turno successivo, e lo scrive nel suo thread.',
  'board.spend.noCaps': 'Nessun tetto: nessun freno, nessun avviso. Il numero sopra si vede comunque.',
  'board.spend.saveFailed': 'Il tetto non è stato salvato: vale ancora quello di prima. Riprova.',

  'cost.title': 'Consumo · contesto × chiamate',
  'cost.agent': 'Agente della board',
  'cost.agentUnpriced': '(+{tokens} senza quota)',
};

export default SPEND_IT;
