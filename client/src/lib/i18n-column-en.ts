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
  'notices.title': 'System notices',
  'notices.more': '{n} more notices',
  'notices.hold': 'Writes are held',
  'notices.hold.for': 'Writes held · waiting for {names}',
  'notices.degraded': 'The server does not start by itself',
  'notices.server.back': 'The app went back to the previous server',
  'notices.server.back.why': 'The new server did not work, so Topics started the previous one. Your data is safe and you can keep working. The next version of the app tries the new one again.',
  'notices.server.busy': 'Another Topics server is still running',
  'notices.server.busy.why': 'It holds the data of this app, so the new one cannot start. If this stays, restart the computer.',
  'notices.server.preparing': 'Topics is getting your data ready',
  'notices.server.preparing.why': 'The first start after an update can take more than ten minutes with a large database. Leave the app open: it connects by itself.',
  'notices.server.down': 'Topics cannot start its server',
  'notices.server.down.why': 'No server started. Quit and open Topics again; if this stays, install the latest version again: your data stays where it is.',
  'notices.chunkFailed':'A part of the app is missing',
  'notices.build.why': 'Reload when it suits you: nothing you wrote is lost.',
  'notices.link.lost': 'Connection lost',
  'notices.link.retryIn': 'trying again in {s} s',
  'notices.link.retrying': 'trying again now',
} satisfies Dict;

export default COLUMN_EN;
