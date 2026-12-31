/**
 * client/src/lib/i18n-system-row-it.ts - the strings of the user bar at the
 * foot of the sidebar (the card's figures, the Mac's load, the «Sistema» entry
 * of the user menu), in Italian. Apart from the page's own catalogue because
 * the card is in the first bundle and the System page is not.
 */
import type { Dict } from './i18n-types';

const SYSTEM_ROW_IT: Dict = {
  'system.row': 'Sistema',
  'system.rowProblems': '{n} da sistemare',
  'userBar.memory': 'Memoria usata da Topics, app e server: {value}',
  'userBar.memoryPartial': 'Memoria usata da Topics, app e server: circa {value}, una delle due parti non si misura da qui',
  'userBar.memoryOpens': 'Clic: apre Processi, con cosa pesa adesso',
  'userBar.cpu': 'Processore usato da Topics, app e server: {value} di tutto il Mac (100% = tutti i core occupati)',
  'userBar.fps': 'Fluidità di Topics: {fps} fotogrammi al secondo, minimo {min} negli ultimi {span}; sotto 30 sta laggando',
  'userBar.fpsNow': 'Fluidità di Topics: {fps} fotogrammi al secondo; sotto 30 sta laggando',
  'userBar.spanSeconds': '{n} s',
  'userBar.spanMinutes': '{n} min',
  'userBar.mac.ok': 'Carico del Mac: {pct} ({axis}), tranquillo',
  'userBar.mac.busy': 'Carico del Mac: {pct} ({axis}), occupato',
  'userBar.mac.critical': 'Carico del Mac: {pct} ({axis}), al limite',
  'userBar.mac.unknown': 'Carico del Mac non misurabile da qui: lo vede solo l’app desktop',
  'userBar.mac.scale': 'È il Mac intero, non solo Topics: verde sotto il 60%, ambra fino all’85%, rosso sopra.',
  'userBar.mac.axisCpu': 'CPU',
  'userBar.mac.axisRam': 'RAM',
  'userBar.usage': 'Consumi',
  'userBar.week': '{pct}% della settimana',
  'userBar.weekShort': 'non basta fino al rinnovo',
  'userBar.people': 'Amici e organizzazioni',
  'userBar.here': '{n} qui adesso',
  'userBar.help': 'Aiuto e versione',
  'userBar.updateReady': 'Aggiornamento pronto',
};

export default SYSTEM_ROW_IT;
