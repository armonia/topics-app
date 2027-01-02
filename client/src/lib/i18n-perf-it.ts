/**
 * Italian words of the Performance panel.
 * No code of the entry reads them, so they travel with whoever does: `i18n-perf-words.ts`.
 */
import type { Dict } from './i18n-types';

const PERF_IT: Dict = {
  // Diagnosis text: titles are joined from pieces, so every piece is a key, or a
  // sentence would come out half translated.
  'perf.na': 'n/d',
  'perf.spawns.line': 'Processi avviati negli ultimi {min} min: {rows}',
  'perf.spawns.gitStatus': 'stato Git',
  'perf.spawns.other': 'altri',
  'perf.spawns.none': 'Nessun processo avviato',
  'perf.nativeGit.setting': 'Stato Git senza processi',
  'perf.nativeGit.active': 'Attivo: {n} ricalcoli senza processi',
  'perf.nativeGit.unavailable': 'Modulo nativo assente: si usa git',
  'perf.nativeGit.disabled': 'Spento: si usa git',
  'perf.nativeGit.checking': 'Lettura dello stato',
  'perf.nativeFileTree.setting': 'Visita file nativa',
  'perf.nativeFileTree.active': 'Attiva: {n} visite native',
  'perf.nativeFileTree.unavailable': 'Addon nativo assente: visita JavaScript',
  'perf.nativeFileTree.disabled': 'Spenta: visita JavaScript',
  'perf.nativeFileTree.checking': 'Lettura dell’albero file',
  'perf.ptyBridge.line': 'Bridge terminali: {name} · {reason}',
  'perf.ptyBridge.rust': 'Rust',
  'perf.ptyBridge.node': 'Node',
  'perf.ptyBridge.unknown': 'non identificato',
  'perf.ptyBridge.connected': 'Bridge connesso',
  'perf.ptyBridge.disconnected': 'Bridge non connesso',
  'perf.ptyBridge.reason.reused': 'bridge già attivo riusato',
  'perf.ptyBridge.reason.override': 'override configurato',
  'perf.ptyBridge.reason.checkout': 'binario Rust del checkout',
  'perf.ptyBridge.reason.notBuilt': 'Rust non compilato, ripiego Node',
  'perf.ptyBridge.reason.notConnected': 'non ancora avviato',
  'perf.ptyBridge.reason.disconnected': 'connessione chiusa',
  'perf.ptyBridge.setting': 'Bridge terminali Rust',
  'perf.rustGate.setting': 'Controllo degli accessi in Rust',
  'perf.rustGate.hint': 'Sperimentale. Chi può entrare lo decide il server Rust davanti, al posto di Bun. Vale dal prossimo avvio del server.',
  'perf.rustFront.setting': 'Server Rust davanti',
  'perf.rustFront.hint': 'Sperimentale, usa più memoria. La modifica vale dal prossimo avvio del server.',
  'perf.rustFront.state': 'Sperimentale, usa più memoria. Risponde {name}: {reason}. La modifica vale dal prossimo avvio del server.',
  'perf.rustFront.reason.off': 'Rust spento',
  'perf.rustFront.reason.serving': 'sta davanti, Bun lavora dietro',
  'perf.rustFront.reason.notBuilt': 'il programma Rust non c’è',
  'perf.rustFront.reason.notStarted': 'Rust non è partito',
  'perf.rustFront.reason.gaveUp': 'Rust non restava in piedi',
  'perf.ptyBridge.state': 'Risponde {name}: {reason}. {next}',
  'perf.ptyBridge.since': 'avviato il {date}',
  'perf.ptyBridge.nextStart': 'La modifica vale dal prossimo avvio del bridge.',
  'perf.ptyBridge.reason.disabled': 'Rust spento, uso Node',
  'perf.ptyBridge.reason.stale': 'binario più vecchio dei sorgenti, ricostruisci con scripts/build-pty-bridge.sh',
  'perf.serverTitleFleet': 'Somma RSS dei {n} processi lato server: server Bun',
  'perf.serverTitleRoot': ' + {kind} ({procs} proc., {mb} MB)',
  'perf.serverTitleHeap': ' · heap del server {mb} MB',
  'perf.serverTitleSingle': 'RSS del processo server Bun',
  'perf.serverTitleHeapShort': ' · heap {mb} MB',
  'perf.q1': 'Va veloce?',
  'perf.q2': 'Quanto costa?',
  'perf.refreshRate': 'Fluidità',
  'perf.refreshRate.hint': "Automatica: massima con l'alimentatore, 60 a batteria. Scendere a 60 vale dalla prossima apertura di Topics. Con Riduci movimento resta 60.",
  'perf.refreshRate.auto': 'Automatica',
  'perf.refreshRate.sixty': '60',
  'perf.refreshRate.max': 'Massima',
  'perf.fpsAvg': 'fps · media {n}',
  'perf.interaction.heading': 'Interazioni',
  'perf.interaction.worst': 'la peggiore {ms} ms su {target}',
  'perf.interaction.none': 'nessuna sopra {ms} ms',
  'perf.interaction.unsupported': 'non misurate da questo motore',
  'perf.interaction.p95': 'p95 {p95} ms su {total} interazioni, {slow} lente',
  'perf.interaction.p95Under': 'p95 sotto {ms} ms su {total} interazioni',
  'perf.storage.usage': 'Memoria locale {used} di {limit} MB',
  'perf.storage.refused': '{n} scritture rifiutate',
  'perf.storage.userData': '{n} erano testo non salvato',
  'perf.procCount': '{n} processi',
  // The weight inventory broken down by feature. "Held" and not "in memory":
  // those numbers are COUNTS, not megabytes, and the section exists precisely
  // to say that they do not add up with the ones above.
  'perf.inventory.heldHeading': 'Trattenuto (conteggi, non MB)',
  'perf.inventory.sessionsNoProject': 'Sessioni senza progetto',
  'perf.inventory.includesSessions': '(comprende le sessioni)',
  'perf.inventory.insideBridge': '(dentro il ponte)',
  'perf.inventory.insideApp': "(dentro «L'app»)",
  'perf.sampling': 'campionamento…',
  'perf.partialReading': 'lettura parziale',
  'perf.inventory.unmeasured': 'non misurato',
  // The percentage in the preview is the TOTAL (app + agents and services), 0-100
  // of the whole machine. The two tiles use the same key for their own half.
  'perf.cpuTotal': '{pct}% CPU',
  // Two tiles and not five: the only two halves closed in different ways, one by
  // closing panels, the other by stopping sessions.
  'perf.tileApp': "L'app",
  'perf.tileAppTitle': "La finestra che stai guardando e i suoi processi. Si alleggerisce chiudendo pannelli e schede.",
  'perf.tileAgents': 'Agenti e servizi ({n})',
  'perf.residentInline': 'Di cui in RAM adesso: {mb} MB (il resto e\' compresso o in swap).',
  'perf.compressedInline': 'Compressi o in swap: {n} MB.',
  'perf.cpuInline': 'CPU dell\'app: {pct}% della macchina.',
  'perf.cpuServerInline': 'CPU di agenti e servizi: {pct}% della macchina.',
  'perf.memShellTitle': 'Memoria del processo shell di Topics (RSS). NON include i processi WKWebView (contenuto browser dei pannelli).',
  'perf.memFootprintTitle': 'Memoria di tutti i {n} processi della finestra, la stessa cifra di «Memoria» in Monitoraggio Attività.',
  'perf.memRssTitle': 'Memoria residente (RSS) dei processi della shell. Activity Monitor mostra un valore più alto (footprint).',
  'perf.shellRssTitle': 'RSS del processo shell di Topics · i processi WKWebView dei pannelli non sono inclusi (macOS li scorpora)',
  'perf.verdict.noAccel': 'Accelerazione hardware OFF. È la causa principale dei pochi FPS.',
  'perf.verdict.compressed': '{gb} GB compressi o in swap. Chiudi qualche pannello browser.',
  // This is not an alarm, it is the opposite. It says the big number is
  // overstating things: most of it has already gone back to the system, and the
  // RAM genuinely occupied is the smaller figure.
  'perf.verdict.mostlySwapped': 'Il {pct}% e\' gia\' compresso o in swap: in RAM adesso {mb} MB.',
  'perf.verdict.loaded': 'Processo Topics sotto carico',
  'perf.keptSites.title': 'Siti sempre attivi',
  'perf.keptSites.forget': 'Togli',
};

export default PERF_IT;
