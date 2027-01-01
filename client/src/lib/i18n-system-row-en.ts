/**
 * client/src/lib/i18n-system-row-en.ts - the strings of the user bar at the
 * foot of the sidebar (the card's figures, the Mac's load, the «System» entry
 * of the user menu), in English.
 */
import type { Dict } from './i18n-types';

const SYSTEM_ROW_EN: Dict = {
  'system.row': 'System',
  'system.rowProblems': '{n} to fix',
  'userBar.memory': 'Memory used by Topics, app and server: {value}',
  'userBar.memoryPartial': 'Memory used by Topics, app and server: about {value}, one of the two parts cannot be measured from here',
  'userBar.memoryOpens': 'Click: opens Processes, with what weighs now',
  'userBar.cpu': 'Processor used by Topics, app and server: {value} of the whole Mac (100% = every core busy)',
  'userBar.fps': 'Topics smoothness: {fps} frames per second, lowest {min} in the last {span}; under 30 it is lagging',
  'userBar.fpsNow': 'Topics smoothness: {fps} frames per second; under 30 it is lagging',
  'userBar.spanSeconds': '{n} s',
  'userBar.spanMinutes': '{n} min',
  'userBar.mac.ok': 'Mac load: {pct} ({axis}), quiet',
  'userBar.mac.busy': 'Mac load: {pct} ({axis}), busy',
  'userBar.mac.critical': 'Mac load: {pct} ({axis}), at its limit',
  'userBar.mac.unknown': 'Mac load cannot be measured from here: only the desktop app sees it',
  'userBar.mac.scale': 'This is the whole Mac, not just Topics: green under 60%, amber up to 85%, red above.',
  'userBar.mac.axisCpu': 'CPU',
  'userBar.mac.axisRam': 'RAM',
  'userBar.usage': 'Usage',
  'userBar.week': '{pct}% of the week',
  'userBar.weekShort': 'it does not last until it renews',
  'userBar.people': 'Friends and organizations',
  'userBar.here': '{n} here now',
  'userBar.help': 'Help and version',
  'userBar.updateReady': 'Update ready',
};

export default SYSTEM_ROW_EN;
