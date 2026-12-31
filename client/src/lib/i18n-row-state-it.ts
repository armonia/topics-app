/** The words of a row's state (`StateSign`, `RowEnd`), in Italian: they travel with the column, not with the start. */
import type { Dict } from './i18n-types';

const ROW_STATE_IT: Dict = {
  'rowState.needs-you': 'Ha bisogno di te',
  'rowState.error': 'Si è fermata per un errore',
  'rowState.working': 'Al lavoro',
  'rowState.unread': 'Finita, da leggere',
  'rowState.waiting': 'In attesa',
  'rowState.wait.place': 'Aspetta un posto libero',
  'rowState.wait.checks': 'Aspetta l\u2019esito dei controlli',
  'rowState.errorWord': 'Errore',
  'rowState.failed': 'L\u2019ultimo turno è finito male',
  'rowState.ask.question': 'Ti chiede:',
  'rowState.ask.permission': 'Ti chiede il permesso:',
  'rowState.ask.permissionBare': 'Ti chiede un permesso',
  'rowState.ask.plan': 'Ti chiede di approvare:',
  'rowState.ask.planBare': 'Ti chiede di approvare il piano',
  'rowState.ask.review': 'Ti chiede di guardare:',
  'rowState.ask.parked': 'Aspetta te:',
  'rowState.ask.bare': 'Aspetta una tua risposta',
  'rowState.inside.ask.one': '1 chiede',
  'rowState.inside.ask.many': '{n} chiedono',
  'rowState.inside.unread.one': '1 da leggere',
  'rowState.inside.unread.many': '{n} da leggere',
  'rowState.inside.failed.one': '1 errore',
  'rowState.inside.failed.many': '{n} errori',
  'rowState.cardsWait': '{n} da guardare',
};

export default ROW_STATE_IT;
