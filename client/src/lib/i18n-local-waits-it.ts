/** client/src/lib/i18n-local-waits-it.ts - the strings of the local waits in Italian, the mirror of `-en.ts`. */
import type { Dict } from './i18n-types';

const LOCAL_WAITS_IT: Dict = {
  'localWait.exists': 'Aspetta che esista il file {target}',
  'localWait.contains': 'Aspetta che il file {target} contenga «{text}»',
  'localWait.changes': 'Aspetta che cambi il file {target}',
  'localWait.pid': 'Aspetta che finisca il processo {target}',
  'localWait.launchd': 'Aspetta che finisca il lavoro launchd {target}',
  'localWait.short.file': 'Aspetta un file su questo computer',
  'localWait.short.process': 'Aspetta la fine di un lavoro su questo computer',
  'localWait.someChat': 'Una chat',
  'localWait.times': 'Da {since}, scade {expires}',
  'localWait.cancel': 'Annulla',
  'localWait.cancelAria': 'Annulla l’attesa di {target}',
  'localWait.cancelFailed': 'Non sono riuscito ad annullare l’attesa. Riprova.',
  'localWait.list.title': 'Attese sul computer',
  'localWait.list.count': '{n} aperte',
};

export default LOCAL_WAITS_IT;
