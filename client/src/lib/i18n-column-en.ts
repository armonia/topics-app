/**
 * The words of the side column's rows (a project's own row and its channels), in English.
 *
 * A fragment of its own because both catalogues sit past their size ceiling.
 */
import type { Dict } from './i18n-types';

const COLUMN_EN = {
  'channelRow.more': '{n} more channels',
  'channelRow.unnamed': 'Unnamed channel',
  'channelRow.down': 'Not connected',
  'channelRow.downWhy': 'The channel service does not answer: this is the last thing known.',
  'channelRow.answering': 'Answering',
  'channelRow.read': 'Read',
  'channelRow.markRead': 'Mark as read',
  'channelRow.rules': 'Channel rules',
  'sidebar.foldNamed': 'Collapse {name}',
  'sidebar.unfoldNamed': 'Expand {name}',
  'sidebar.projectUsage': 'Usage and limits',
  'sidebar.projectNamed': '{name} project',
  'sidebar.projectLastActivity': 'Last activity: {when}',
  'rowState.needs-you': 'Needs you',
  'rowState.error': 'Stopped on an error',
  'rowState.working': 'At work',
  'rowState.unread': 'Finished, to read',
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
  'rowState.cardsWait': '{n} to look at',
  'notices.title': 'System notices',
  'notices.more': '{n} more notices',
  'notices.hold': 'Writes are held',
  'notices.hold.for': 'Writes held · waiting for {names}',
  'notices.degraded': 'The server does not start by itself',
  'notices.chunkFailed': 'A part of the app is missing',
  'notices.build.why': 'Reload when it suits you: nothing you wrote is lost.',
  'notices.link.lost': 'Connection lost',
  'notices.link.retryIn': 'trying again in {s} s',
  'notices.link.retrying': 'trying again now',
} satisfies Dict;

export default COLUMN_EN;
