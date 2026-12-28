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
} satisfies Dict;

export default COLUMN_EN;
