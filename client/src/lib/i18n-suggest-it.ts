/** Italian words of the suggestions on a text (FILE-32): `i18n-suggest-words.ts`. */
import type { Dict } from './i18n-types';

const SUGGEST_IT: Dict = {
  'suggest.field': 'Testo da correggere',
  'suggest.send': 'Finito, controllale',
  'suggest.close': 'Chiudi',
  'suggest.saved': 'Salvato',
  'suggest.saving': 'Salvo…',
  'suggest.savedHereOnly': 'Non salvato sul server: resta su questo dispositivo, riprovo.',
  'suggest.saveFailed': 'Non riesco a salvare: non chiudere, riprovo.',
  'suggest.unread': 'Non riesco a leggere le correzioni già fatte.',
  'suggest.retry': 'Riprova',
  'suggest.movedOn': 'Il testo è cambiato nel frattempo: stai correggendo la versione di prima.',
  'suggest.delivered': 'Consegnate',
  'suggest.sent': 'Correzioni consegnate alla chat',
  'suggest.notSent': 'Correzioni non consegnate: sono ancora qui, riprova.',
  'suggest.noChat': 'Apri una chat di questo progetto, poi consegna.',
  'suggest.undo': 'Annulla modifica',
  'suggest.addNote': 'Aggiungi nota',
  'suggest.removeNote': 'Togli la nota',
  'suggest.notePlaceholder': 'La tua nota su queste parole',
  'suggest.add': 'Aggiungi',
  'suggest.cancel': 'Annulla',
  'suggest.message.lead': 'Ho corretto il testo che comincia con {text}.',
  'suggest.message.file': 'File: {file}',
  'suggest.message.place': 'Riga {line}, in {words}',
  'suggest.message.emptyLine': 'Riga {line} (vuota)',
  'suggest.message.before': 'Prima: {before}',
  'suggest.message.after': 'Dopo: {after}',
  'suggest.message.added': 'Aggiunto: {after}',
  'suggest.message.removed': 'Tolto: {before}',
  'suggest.message.notes': 'Note:',
  'suggest.message.note': 'su {quote}: {note}',
  'suggest.message.ask': 'Verificale una per una. Per ciascuna dimmi se è entrata, se è entrata cambiata o se non è entrata, e perché. Poi riscrivi il testo nuovo in un blocco di testo.',
};

export default SUGGEST_IT;
