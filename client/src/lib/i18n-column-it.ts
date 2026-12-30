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
  'notices.server.back': 'L’app è tornata al server di prima',
  'notices.server.back.why': 'Il server nuovo non ha funzionato, così Topics ha avviato quello di prima. I tuoi dati sono al sicuro e puoi continuare a lavorare. La prossima versione dell’app riprova quello nuovo.',
  'notices.server.busy': 'C’è ancora un altro server di Topics acceso',
  'notices.server.busy.why': 'Tiene occupati i dati di questa app, quindi quello nuovo non parte. Se resta così, riavvia il computer.',
  'notices.server.preparing': 'Topics sta preparando i dati',
  'notices.server.preparing.why': 'Il primo avvio dopo un aggiornamento, con un archivio grande, può richiedere anche più di dieci minuti. Lascia l’app aperta: si collega da sola.',
  'notices.server.down': 'Topics non riesce ad avviare il server',
  'notices.server.down.why': 'Nessun server si è avviato. Chiudi e riapri Topics; se resta così, reinstalla l’ultima versione: i tuoi dati restano dove sono.',
  'notices.chunkFailed':'Una parte dell\u2019app manca',
  'notices.build.why': 'Ricarica quando ti va: non perdi niente di ciò che hai scritto.',
  'notices.link.lost': 'Connessione persa',
  'notices.link.retryIn': 'riprovo fra {s} s',
  'notices.link.retrying': 'riprovo adesso',
};

export default COLUMN_IT;
