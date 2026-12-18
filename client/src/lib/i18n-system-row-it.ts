/**
 * client/src/lib/i18n-system-row-it.ts - the strings of the user bar at the
 * foot of the sidebar (the card's figures, the Mac's load, the «Sistema» entry
 * of the user menu), in Italian. Apart from the page's own catalogue because
 * the card is in the first bundle and the System page is not.
 */
import type { Dict } from './i18n-types';

const SYSTEM_ROW_IT: Dict = {
  'system.row': 'Sistema',
  'system.rowTitle': 'Salute, harness, strumenti e memorie degli agenti',
  'system.rowProblems': '{n} da sistemare',
  'system.problemsOne': '1 problema da sistemare: apri Sistema dal menu',
  'system.problemsMany': '{n} problemi da sistemare: apri Sistema dal menu',
  'userBar.memory': 'Memoria usata da Topics, app e server: {value}',
  'userBar.memoryPartial': 'Memoria usata da Topics, app e server: circa {value}, una delle due parti non si misura da qui',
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
  'userBar.alarm.offline': 'Collegamento col server interrotto: i numeri restano all’ultima lettura finché non torna.',
  'userBar.alarm.data': 'Avviso sui dati: {text}',
  'userBar.menuShortcut': '{keys} apre il menu',
  'userBar.performanceAndAgents': 'Prestazioni e agenti',
};

export default SYSTEM_ROW_IT;
