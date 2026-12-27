/**
 * The words of the side column's rows (a project's own row and its channels), in Italian.
 *
 * A fragment of its own because both catalogues sit past their size ceiling.
 */
import type { Dict } from './i18n-types';

const COLUMN_IT: Dict = {
  'channelRow.more': 'Altri {n} canali',
  'channelRow.unnamed': 'Canale senza nome',
  'channelRow.down': 'Non collegato',
  'channelRow.downWhy': 'Il servizio dei canali non risponde: qui resta l\u2019ultima cosa nota.',
  'channelRow.answering': 'Sta rispondendo',
  'channelRow.read': 'Leggi',
  'channelRow.markRead': 'Segna come letto',
  'channelRow.rules': 'Regole del canale',
  'sidebar.foldNamed': 'Comprimi {name}',
  'sidebar.unfoldNamed': 'Espandi {name}',
  'sidebar.projectUsage': 'Consumi e limiti',
  'sidebar.projectNamed': 'Progetto {name}',
  'sidebar.projectLastActivity': 'Ultima attività: {when}',
  'rowState.needs-you': 'Ha bisogno di te',
  'rowState.error': 'Si è fermata per un errore',
  'rowState.working': 'Al lavoro',
  'rowState.unread': 'Finita, da leggere',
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
  'rowState.cardsWait': '{n} da guardare',
  'notices.title': 'Avvisi di sistema',
  'notices.more': 'Altri {n} avvisi',
  'notices.hold': 'Scritture ferme',
  'notices.hold.for': 'Scritture ferme · aspetto {names}',
  'notices.degraded': 'Il server non parte da solo',
  'notices.chunkFailed': 'Una parte dell\u2019app manca',
  'notices.build.why': 'Ricarica quando ti va: non perdi niente di ciò che hai scritto.',
  'notices.link.lost': 'Connessione persa',
  'notices.link.retryIn': 'riprovo fra {s} s',
  'notices.link.retrying': 'riprovo adesso',
};

export default COLUMN_IT;
