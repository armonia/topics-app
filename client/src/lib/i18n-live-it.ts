/**
 * The Italian words of what is under way (a command, a file being written, a
 * call, the checks of a card). They come with the views that read them, not with
 * the opening page; the English ones are in `i18n-en.ts`, which is not on it either.
 */
import type { Dict } from './i18n-types';

const LIVE_IT: Dict = {
  'tool.shell.silent': 'Sta girando da {elapsed}, non ha ancora scritto niente',
  'tool.shell.silentNow': 'Sta girando, non ha ancora scritto niente',
  'tool.shell.waiting': "Sta girando da {elapsed}, l'uscita non è ancora arrivata",
  'tool.shell.waitingNow': "Sta girando, l'uscita non è ancora arrivata",
  'tool.shell.queued': 'Parte quando finiscono i comandi prima di lui',
  'tool.shell.line': 'In fila da {elapsed}: il Mac è carico, parte da solo',
  'tool.shell.lineNow': 'In fila: il Mac è carico, parte da solo',
  'tool.shell.frozen': 'Fermo da {elapsed}: il Mac è carico, riprende da solo',
  'tool.shell.frozenNow': 'Fermo: il Mac è carico, riprende da solo',
  'tool.call.noAnswer': 'Non ha ancora risposto',
  'tool.call.received': 'Ricevuti {size}',
  'tool.shell.sleepLeft': ' · sleep: mancano {left}',
  'tool.writingInput': 'sta scrivendo il comando…',
  'tool.writingFile': 'sta scrivendo il file…',
  'tool.writingFile.line': '1 riga finora',
  'tool.writingFile.lines': '{n} righe finora',
  'tool.writingFile.before': 'testo da cambiare',
  'tool.writingFile.after': 'testo nuovo',
  'tool.writingCall': 'sta preparando la chiamata…',
  'board.task.checks.running': 'Controlli prima della revisione, in corso',
  'board.task.checks.runningProgress': 'Controlli prima della revisione, {done} di {total}',
  'board.task.checks.step.waiting': 'in attesa',
  'board.task.checks.step.running': 'gira da {elapsed}',
  'board.task.checks.step.queued': 'in fila da {elapsed}',
  'board.task.checks.step.frozen': 'fermo da {elapsed}, il Mac è carico',
  'board.task.checks.step.unknown': 'non misurato',
  'board.task.checks.step.skipped': 'saltato',
};

export default LIVE_IT;
