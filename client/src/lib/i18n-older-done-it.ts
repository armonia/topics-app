/**
 * client/src/lib/i18n-older-done-it.ts - the line a project board shows when it
 * loaded only its most recent closed cards, in Italian. Mirror of
 * `i18n-older-done-en.ts`, loaded by `OlderDoneNote.tsx` (`addCatalogue`).
 */
import type { Dict } from './i18n-types';

const OLDER_DONE_IT: Dict = {
  'board.olderDone.note': 'Qui ci sono le {shown} chiuse più recenti: altre {hidden} più vecchie non sono caricate.',
  'board.olderDone.show': 'Mostra tutte',
};

export default OLDER_DONE_IT;
