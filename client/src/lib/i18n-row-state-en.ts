/** The words of a row's state (`StateSign`, `RowEnd`), in English: they travel with the column, not with the start. */
import type { Dict } from './i18n-types';

const ROW_STATE_EN: Dict = {
  'rowState.needs-you': 'Needs you',
  'rowState.error': 'Stopped on an error',
  'rowState.working': 'At work',
  'rowState.unread': 'Finished, to read',
  'rowState.waiting': 'Waiting',
  'rowState.wait.place': 'Waits for a free place',
  'rowState.wait.checks': 'Waits for its checks',
  'rowState.errorWord': 'Error',
  'rowState.failed': 'The last turn ended badly',
  'rowState.ask.question': 'Asks you:',
  'rowState.ask.permission': 'Asks permission:',
  'rowState.ask.permissionBare': 'Asks your permission',
  'rowState.ask.plan': 'Asks you to approve:',
  'rowState.ask.planBare': 'Asks you to approve the plan',
  'rowState.ask.review': 'Asks you to look at:',
  'rowState.ask.parked': 'Waits for you:',
  'rowState.ask.bare': 'Waits for your answer',
  'rowState.inside.ask.one': '1 asks',
  'rowState.inside.ask.many': '{n} ask',
  'rowState.inside.unread.one': '1 to read',
  'rowState.inside.unread.many': '{n} to read',
  'rowState.inside.failed.one': '1 failed',
  'rowState.inside.failed.many': '{n} failed',
  'rowState.cardsWait': '{n} to look at',
};

export default ROW_STATE_EN;
