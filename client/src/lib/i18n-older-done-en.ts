/**
 * client/src/lib/i18n-older-done-en.ts - the line a project board shows when it
 * loaded only its most recent closed cards, in English. Mirror of
 * `i18n-older-done-it.ts`, loaded by `OlderDoneNote.tsx` (`addCatalogue`).
 */
import type { Dict } from './i18n-types';

const OLDER_DONE_EN: Dict = {
  'board.olderDone.note': 'These are the {shown} most recent closed cards: {hidden} older ones are not loaded.',
  'board.olderDone.show': 'Show all',
};

export default OLDER_DONE_EN;
