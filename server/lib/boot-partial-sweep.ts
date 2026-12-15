// boot-partial-sweep.ts — notifica nella chat quando un turno viene resettato
// al riavvio del server.
//
// PERCHE' E' UN MODULO. Il partial sweep di boot (`server.ts`) tocca ogni
// sessione con `partial=1` e decide se tenerla (figlio vivo nel broker) o
// resettarla (figlio morto). Fino al 2026-08-18, quando resettava non diceva
// niente nella chat: l'utente vedeva solo il cartello "Interrotto" dentro il
// blocco del tool, non un messaggio leggibile nel thread.
//
// Questo modulo isola la logica: inserimento della notifica E decisione
// kept/reset. Si iniettano il database e il set di sessioni vive nel broker;
// non si aprono connessioni, non si fa broadcast. Testabile in isolamento con
// un database in-memory senza avviare il server intero.
//
// QUALE RAMO SCATTA DAVVERO. Il ramo "kept" (figlio vivo nel broker) resta qui
// perche' e' il fail-safe corretto e le chat su provider `claude-code` possono
// ancora prenderlo. Ma per le card sul runtime nativo `topics` e' irraggiungibile
// per costruzione: il nativo non ha `reattach`, un turno nativo vive DENTRO il
// processo del server, e quando il server muore non resta nessun figlio da
// adottare. Misura sul database vivo: 365 riprese in diretta il 13/08, zero dal
// 17/08, 303 riprese da capo il 18/08. Il muro e' il 16/08, quando le card sono
// passate al nativo. Quindi per una card il ramo che scatta e' SEMPRE il reset,
// ed e' esattamente per questo che il reset non puo' piu' essere muto.
//
// For a native CHAT the reset is not the end: the notice written here is the
// one `lib/ripresa-boot.ts` reads to resume the turn on its own (with a
// continuation note if the turn had already done work). That is why, since
// 04/10, the restart gate treats a native chat as recoverable
// (`turnSurvivesRestart` in `lib/quiescence.ts`) instead of waiting for it.
//
// IL MESSAGGIO CHE INSERISCE usa il prefisso ⚠️ che il client gia' riconosce
// come "turno in errore" (LEGACY_ERROR_PREFIX in turnError.ts). Questo attiva
// due comportamenti esistenti senza nessun cambiamento al client:
//   1. il banner ambra che spiega cosa e' andato storto;
//   2. il bottone "Riprova" (turnIsOnlyError = true, niente tool_calls).
// Il bottone ripesca l'ultimo messaggio dell'utente e lo reinvia: esattamente
// quello che la task chiedeva come "modo per riprendere senza riscrivere".

/**
 * Il testo del messaggio di notifica.
 *
 * Sta qui (non solo in server.ts) cosi' i test possono asserire sul contenuto
 * esatto senza accoppiare la stringa letterale in piu' posti.
 */
import type { OutboundMessage } from "../../shared/ws-outbound";
import type { ContentBlock } from "../types";

export const RESTART_INTERRUPTED_MARKER =
  "\u26a0\ufe0f Turno interrotto da un riavvio del server. Il messaggio che hai inviato e' ancora qui: premi Riprova per inviarlo di nuovo.";

/** Minimo di database che serve per il sweep e l'inserimento della notifica. */
export interface PartialSweepDb {
  query(sql: string): {
    get(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
  };
  run(sql: string, params?: unknown[]): { changes: number };
}

/** Il risultato di un singolo giro del partial sweep. */
export interface SweepResult { cleared: number; kept: number }

/** The chats with a half-written message: read through `idx_messages_partial`,
 *  which holds only those rows (db-sweep-plans.test.ts checks the plan). */
export const PARTIAL_SESSIONS_SQL = "SELECT DISTINCT session_key AS sk FROM messages WHERE partial = 1";

/**
 * Esegue il partial sweep su un database gia' aperto.
 *
 * La decisione per ogni session_key con partial=1:
 *   - `listConfirmed=false` → nessun reset (fail-safe: non orfaniamo turni forse vivi).
 *   - `listConfirmed=true && liveSessions.has(sk)` → tenuto (il figlio e' vivo nel broker).
 *   - `listConfirmed=true && !liveSessions.has(sk)` → reset + notifica nella chat.
 *
 * La funzione e' pura rispetto al resto del server: non apre connessioni, non
 * fa broadcast, non conosce il broker. Chi la chiama ha gia' risolto queste
 * dipendenze e passa `liveSessions` gia' popolato.
 *
 * `generateId` e `now` sono iniettati per rendere la funzione deterministica
 * in test (comportamento identico a `insertRestartNotification`).
 */
export function runBootPartialSweep(
  db: PartialSweepDb,
  opts: {
    listConfirmed: boolean;
    liveSessions: ReadonlySet<string>;
    generateId?: () => string;
    now?: () => string;
  }
): SweepResult {
  const { listConfirmed, liveSessions, generateId, now } = opts;
  let cleared = 0, kept = 0;

  const skRows = db.query(PARTIAL_SESSIONS_SQL).all() as Array<{ sk: string }>;

  for (const row of skRows) {
    // Teniamo il segnale mid-turn quando:
    //   - la lista broker non e' confermata (fail-safe), OPPURE
    //   - il figlio e' ancora vivo nel broker (riadozione al riavvio).
    if (!listConfirmed || liveSessions.has(row.sk)) {
      keptAtBoot.add(row.sk);
      kept++;
      continue;
    }

    // The row says the restart cut it: that is what `read_chat_messages` and
    // `send_chat_message` read, instead of guessing from a missing latency.
    const resetChanges = db.run(
      "UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = 'cut-by-restart' WHERE session_key = ? AND partial = 1",
      [row.sk]
    ).changes;
    cleared += resetChanges;

    if (resetChanges > 0) {
      insertRestartNotification(db, row.sk, { generateId, now });
    }
  }

  return { cleared, kept };
}

/** Chats whose partial row the boot sweep kept and nobody closed yet. */
const keptAtBoot = new Set<string>();

/**
 * A partial row the boot sweep KEPT (its child looked alive, or the broker list
 * was unconfirmed) is closed as `cut-by-restart` once the chat accepts a new
 * turn: whoever wrote it is gone, and left open it kept answering `partial`
 * to every reader (the channels service polled one for an hour on 2026-12-11).
 * No notice is written: the new turn is the reply. Returns the rows closed.
 */
export function closeKeptPartials(db: Pick<PartialSweepDb, "run">, sessionKey: string): number {
  // Only chats the boot sweep kept: a partial row of a live process is not ours.
  if (!keptAtBoot.delete(sessionKey)) return 0;
  return db.run(
    "UPDATE messages SET partial = 0, streamed_at = NULL, end_reason = 'cut-by-restart' WHERE session_key = ? AND partial = 1",
    [sessionKey],
  ).changes;
}

/**
 * Inserisce un messaggio di notifica nella sessione `sessionKey` dopo che il
 * partial sweep ha resettato i suoi messaggi parziali.
 *
 * Richiamata solo quando `resetChanges > 0` — cioe' solo se c'era davvero un
 * messaggio parziale da resettare. Se la query fallisce, l'errore viene
 * rilanciato al chiamante (che puo' scegliere di loggarlo e andare avanti).
 *
 * `generateId` e' iniettato per rendere la funzione deterministica in test.
 * `now` e' iniettato per lo stesso motivo.
 *
 * `text` is the notice to write, RESTART_INTERRUPTED_MARKER by default. It is
 * overridden by whoever has another verdict to put in the thread with the same
 * shape (⚠️ + retry button): the boot resume, when it has spent its attempts on
 * the same chain and has to say so instead of stopping in silence.
 */
export function insertRestartNotification(
  db: PartialSweepDb,
  sessionKey: string,
  opts: { generateId?: () => string; now?: () => string; text?: string } = {},
): string {
  const generateId = opts.generateId ?? (() => crypto.randomUUID());
  const now = opts.now ?? (() => new Date().toISOString());
  const text = opts.text ?? RESTART_INTERRUPTED_MARKER;

  const maxRow = db.query(
    "SELECT COALESCE(MAX(sort_order), -1) AS mo FROM messages WHERE session_key = ?"
  ).get(sessionKey) as { mo: number } | null;
  const nextOrder = (maxRow?.mo ?? -1) + 1;

  // IL CARTELLO DEVE STARE NEL FILO, altrimenti non lo legge nessuno.
  //
  // La riga nasceva senza `parent_id`, cioè come una SECONDA RADICE della
  // conversazione. `loadActiveThread` (server/utils.ts) cammina da una radice
  // sola seguendo i rami attivi: una seconda radice non viene mai raggiunta,
  // quindi `/api/history` non la serve e in chat non compare. Misurato il
  // 20/08 sul DB vero: 10 cartelli «Turno interrotto da un riavvio» scritti in
  // un giorno, ZERO visibili — fra cui quelli delle chat che l'utente vedeva
  // ferme senza spiegazione.
  //
  // Il padre è l'ULTIMA riga della sessione: il cartello è la cosa successiva
  // accaduta in quella conversazione, ed è esattamente lì che va letto.
  const ultimo = db.query(
    "SELECT id FROM messages WHERE session_key = ? ORDER BY sort_order DESC, rowid DESC LIMIT 1"
  ).get(sessionKey) as { id: string } | null;

  // AND THE VERDICT TRAVELS IN THE BLOCKS, not only in the text.
  //
  // The boot resume (`ripresa-boot.ts`) decides from the BLOCKS of the last
  // message: no blocks, no decision - it has a test called exactly that. This
  // row was born with the sentence in `content` alone, so the mechanism built
  // to resume the turns the boot itself killed could never see the notice the
  // boot itself had written. Both halves had tests, each with its own fake row;
  // nobody asked whether the notice actually written was one the rule accepts.
  // Read in the chat on 2026-08-28: "now it gives me turn interrupted by a
  // restart", and no resume. The mechanism was on, and could not fire.
  const id = generateId();
  db.run(
    `INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id, branch_index)
     VALUES (?, ?, 'assistant', ?, ?, 0, ?, ?, ?, 0)`,
    [id, sessionKey, text, JSON.stringify(noticeBlocks(text)), now(), nextOrder, ultimo?.id ?? null]
  );
  return id;
}

const noticeBlocks = (text: string): ContentBlock[] => [{ kind: "error", text }];

/**
 * The frame that shows a notice written by `insertRestartNotification` to the
 * windows open on its chat: the row the database holds, same id and blocks, so
 * a later history read finds it already there. Without it a window learnt of a
 * notice written while it was open only on its next history read (card
 * 09d3b815). `blocks`: the row's, when something was added after the insert.
 */
export function restartNotificationFrame(
  topicId: string, sessionKey: string, id: string, text: string, blocks: ContentBlock[] = noticeBlocks(text),
): OutboundMessage {
  return { type: "message:new", topicId, sessionKey, role: "assistant", messageId: id, content: text, preview: text.slice(0, 100), blocks };
}

/**
 * The frame for rows of a chat that changed with no turn's frames to carry
 * them: a sweep closed them, or traced them. The windows open on the chat read
 * the thread again, and `threadChanged` takes that read past the client's
 * history dedup: a plain `topic:updated` is dropped by a window that read the
 * chat in the last 5 s, and at boot every window has just read it on
 * reconnect (card edf3c4db).
 */
export function threadChangedFrame(topic: { id: string }, sessionKey: string): OutboundMessage {
  // The open pane reconciles by the topic's session key and drops a frame without one.
  return { type: "topic:updated", topic: { ...topic, sessionKey }, threadChanged: true };
}
