/** client/src/lib/i18n-local-waits-en.ts - the strings of the local waits in English, the mirror of `-it.ts`. */
import type { Dict } from './i18n-types';

const LOCAL_WAITS_EN: Dict = {
  'localWait.exists': 'Waiting for the file {target} to exist',
  'localWait.contains': 'Waiting for the file {target} to contain «{text}»',
  'localWait.changes': 'Waiting for the file {target} to change',
  'localWait.pid': 'Waiting for process {target} to finish',
  'localWait.launchd': 'Waiting for the launchd job {target} to finish',
  'localWait.short.file': 'Waits for a file on this computer',
  'localWait.short.process': 'Waits for a job on this computer to end',
  'localWait.someChat': 'A chat',
  'localWait.times': 'Since {since}, expires {expires}',
  'localWait.until': 'expires {expires}',
  'localWait.cancel': 'Cancel',
  'localWait.cancelAria': 'Cancel the wait for {target}',
  'localWait.cancelFailed': 'Could not cancel the wait. Try again.',
  'localWait.list.title': 'Waits on this computer',
  'localWait.list.count': '{n} open',
  'topic.waitLine.local': 'Waiting for a file or a process',
  'topic.waitingOnLocal': 'The turn is over: waiting for a file or a process on this computer. It starts writing again when that happens. The chat is free, you can write',
  'chat.closeWait.local': 'a file or a process',
};

export default LOCAL_WAITS_EN;
