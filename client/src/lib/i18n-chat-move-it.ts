/**
 * client/src/lib/i18n-chat-move-it.ts - the MOVE gesture's strings, in Italian (card 43ff321b).
 *
 * The chat menu's move and detach entries, the destination picker, and the notice
 * that says where the chat went with its undo. A fragment of its own for the
 * reason `i18n-chat-it.ts` gives: both catalogues sit near their size ceiling.
 */
import type { Dict } from './i18n-types';

const CHAT_MOVE_IT: Dict = {
  'chatMove.menu.move': 'Sposta',
  'chatMove.menu.detach': 'Stacca',
  'chatMove.grant.label': 'Può spostare altre chat',
  'chatMove.grant.readFailed': 'Non riesco a leggere il permesso di spostamento: {error}',
  'chatMove.grant.writeFailed': 'Non riesco a salvare il permesso di spostamento: {error}',
  'chatMove.picker.title': 'Sposta «{name}»',
  'chatMove.picker.search': 'Cerca una chat o un progetto',
  'chatMove.picker.detach': 'Stacca: torna da sola',
  'chatMove.picker.underChat': 'Sotto una chat',
  'chatMove.picker.noChats': 'Nessuna chat',
  'chatMove.picker.more': 'Altre {n}: scrivi per cercarle',
  'chatMove.picker.inProject': 'In un progetto',
  'chatMove.picker.outOfProjects': 'Fuori dai progetti',
  'chatMove.notice.alreadyThere': '«{name}» è già lì',
  'chatMove.notice.alone': '«{name}» ora è da sola',
  'chatMove.notice.under': '«{name}» ora è sotto «{parent}»',
  'chatMove.notice.theChat': 'la chat',
  'chatMove.notice.inProject': '«{name}» ora è nel progetto {project}',
  'chatMove.notice.outOfProjects': '«{name}» ora è fuori dai progetti',
  'chatMove.notice.back': '«{name}» è tornata dov\'era',
  'chatMove.notice.undo': 'Annulla',
  'chatMove.notice.undoFailed': 'Non riesco ad annullare: {error}',
  'chatMove.notice.moveFailed': 'Non riesco a spostare «{name}»: {error}',
};

export default CHAT_MOVE_IT;
