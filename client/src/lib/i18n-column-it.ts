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
