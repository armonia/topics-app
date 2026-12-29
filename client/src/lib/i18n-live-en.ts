/** The English words of `i18n-live-it.ts`, which come with the views that read them. */
import type { Dict } from './i18n-types';

const LIVE_EN: Dict = {
  'tool.shell.silent': 'Nothing printed yet',
  'tool.shell.waiting': 'No output has arrived yet',
  'tool.shell.queued': 'Starts when the commands before it end',
  'tool.shell.line': 'In line for {elapsed}: the Mac is busy, it starts by itself',
  'tool.shell.lineNow': 'In line: the Mac is busy, it starts by itself',
  'tool.shell.frozen': 'Paused for {elapsed}: the Mac is busy, it resumes by itself',
  'tool.shell.frozenNow': 'Paused: the Mac is busy, it resumes by itself',
  'tool.call.noAnswer': 'No answer yet',
  'tool.call.received': '{size} received',
  'tool.shell.sleepLeft': ' · sleep: {left} left',
  'tool.writingInput': 'writing the command…',
  'tool.writingFile': 'writing the file…',
  'tool.writingFile.line': '1 line so far',
  'tool.writingFile.lines': '{n} lines so far',
  'tool.writingFile.before': 'text to change',
  'tool.writingFile.after': 'new text',
  'tool.writingCall': 'preparing the call…',
  'board.task.checks.running': 'Checks before review, running',
  'board.task.checks.runningProgress': 'Checks before review, {done} of {total}',
  'board.task.checks.step.waiting': 'to come',
  'board.task.checks.step.running': 'running for {elapsed}',
  'board.task.checks.step.queued': 'in line for {elapsed}',
  'board.task.checks.step.frozen': 'paused for {elapsed}, the Mac is busy',
  'board.task.checks.step.unknown': 'not measured',
  'board.task.checks.step.skipped': 'skipped',
};

export default LIVE_EN;
