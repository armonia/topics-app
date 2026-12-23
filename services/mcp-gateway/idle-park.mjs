/**
 * Parcheggio per inattività: quali figli montati vanno rimessi a riposo adesso.
 *
 * Un figlio con autoMount:false deve costare zero finché non serve, ma una volta
 * montato al volo nessuno lo smontava più: il 24/10 sei figli così sono rimasti
 * accesi 37 ore con zero chiamate, 562 MB in tutto. Funzione pura (niente timer,
 * niente I/O, `now` passato da fuori) per poterla provare con un orologio finto.
 */

// Minuti da GATEWAY_IDLE_PARK_MINUTES: assente → 15, 0 → spento. Un valore non
// numerico spegne anche lui: lo dice la riga di avvio nel log.
export function idleParkMs(raw) {
  const minutes = raw === undefined || raw === "" ? 15 : Number(raw);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}

/**
 * @param {{ children: Map, configured: Map, stats: Map }} state  stato del gateway
 * @param {number} now     ms dall'epoch
 * @param {number} idleMs  soglia globale; 0 = parcheggio spento per tutti
 * @returns {string[]} nomi dei figli da parcheggiare
 */
export function idleChildren({ children, configured, stats }, now, idleMs) {
  if (!(idleMs > 0)) return [];
  const out = [];
  for (const [name, c] of children) {
    const cfg = configured.get(name);
    // Solo i figli nati parcheggiati: quelli che partono al boot chi li ha configurati li vuole accesi.
    if (cfg?.autoMount !== false) continue;
    // Una chiamata in corso (anche lunga, es. una ricerca da minuti) non si taglia mai a metà.
    if ((stats.get(name)?.inFlight || 0) > 0) continue;
    // idleParkMinutes del figlio vince sulla soglia globale (0 = mai): chrome-devtools tiene
    // pagina e login dentro il processo, e un agente che aspetta 15 min li perderebbe.
    const ms = ownIdleMs(cfg) ?? idleMs;
    // lastUsedAt = montaggio o fine dell'ultima chiamata, quale viene dopo.
    if (ms > 0 && now - c.lastUsedAt >= ms) out.push(name);
  }
  return out;
}

// Soglia propria del figlio in ms, o null se non ne ha una (vale quella globale).
export function ownIdleMs(cfg) {
  const own = cfg?.idleParkMinutes;
  return own === undefined || own === null ? null : idleParkMs(String(own));
}
