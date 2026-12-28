/**
 * inline-sent-state.ts — che cosa la sessione CLI ha già nel suo contesto.
 *
 * Serve a `adaptInlineSystem` per NON riemettere un preambolo che il
 * destinatario possiede già. Il provider `claude-code` è process-resident: il
 * `<context>` del primo turno è ancora nella sua conversazione al turno trenta.
 * Riappenderlo costa in modo COMPOSTO — i token del turno k li rilegge ogni
 * chiamata successiva — e su una chat reale erano il 15,9% dell'intera sessione.
 *
 * Perché in memoria e non a DB: perdere la mappa costa UNA re-iniezione (~2k
 * token) e si ricostruisce da sola al turno dopo. Una tabella per proteggere
 * 2k token occasionali sarebbe una migration e uno schema da mantenere per
 * sempre. Se un giorno la misura dicesse che i riavvii sono il fattore
 * dominante, questa mappa ha già la forma di una riga
 * (`session_key`, `scope`, `sent_json`) e la si persiste senza toccare i chiamanti.
 */
import { createHash } from "node:crypto";

/** Cap on tracked sessions: beyond it the least recently used one goes. */
const MAX_TRACKED_SESSIONS = 256;

interface SessionState {
  /** `${claudeSessionId}#${compactionCount}`, plus `@${contextEpoch}` on native: see `inlineScope`. */
  scope: string;
  /** `slot → hash` di ciò che la CLI possiede. */
  sent: Map<string, string>;
  /** Native only: see `PinnedContext`. */
  pin?: PinnedContext;
}

/**
 * The shared context a native conversation put in its system prompt. It lives as
 * long as the history does: a compaction keeps it (same session id and epoch),
 * so the system prompt stays the same and no later turn can find it gone.
 */
interface PinnedContext {
  text: string;
  /** `slot → hash` of the documents inside `text`. */
  hashes: ReadonlyMap<string, string>;
}

/** The slots whose documents go in the system prompt on the native runtime. */
export const SHARED_SLOTS: ReadonlySet<string> = new Set(["user-rules", "skills", "user-memory", "project-files"]);

/** A scope without its compaction count. */
function historyOf(scope: string): string {
  return scope.replace(/#\d+(?=@|$)/, "#");
}

function pinFor(state: SessionState | undefined, scope: string): PinnedContext | undefined {
  return state && historyOf(state.scope) === historyOf(scope) ? state.pin : undefined;
}

const states = new Map<string, SessionState>();

/**
 * Shared slots a conversation has been sent a correction of. The history may
 * still hold it, above any system prompt, so once the current document is no
 * longer known to be there (compaction, evicted state) it is sent again.
 * Never evicted: a few names per chat that saw a document change.
 */
const corrections = new Map<string, Correction>();

interface Correction {
  history: string;
  slots: ReadonlySet<string>;
}

function correctedSlots(sessionKey: string, scope: string): ReadonlySet<string> {
  const found = corrections.get(sessionKey);
  return found && found.history === historyOf(scope) ? found.slots : new Set();
}

/** The session part of a scope composed before the CLI session exists. */
const NO_SESSION = "(none)";

/** Hash del contenuto di uno slot. Troncato: qui si confrontano stringhe, non si firma nulla. */
export function hashSlot(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Lo scope lega la memoria a UNA conversazione CLI.
 *
 * - `claudeSessionId` cambia su sessione nuova, `/revive`, o un `--resume` che
 *   atterra altrove: quella CLI non ha mai visto niente.
 * - `compactionCount` cambia dopo una compattazione: la conversazione è un
 *   RIASSUNTO, e nessuno garantisce che il README del progetto sia sopravvissuto
 *   alla sintesi.
 * - `contextEpoch` (native only) changes when the engine rebuilds its
 *   in-memory copy from the stored rows, which never held the preamble.
 *
 * These are the events that can take the preamble out of the conversation,
 * and so exactly the ones that clear the map.
 */
export function inlineScope(
  claudeSessionId: string | null | undefined,
  compactionCount: number,
  contextEpoch?: number,
): string {
  // A provider that keeps the conversation in memory and rebuilds it from the
  // stored rows (native) loses the inline context on every rebuild, with no
  // new CLI session id to say so: its epoch is the third event that clears
  // the map. It sits after `#`, so a rekey never carries marks across it.
  const epoch = contextEpoch === undefined ? "" : `@${contextEpoch}`;
  return `${claudeSessionId ?? NO_SESSION}#${compactionCount}${epoch}`;
}

/**
 * Gli slot già in sessione per questo scope. Scope diverso da quello memorizzato
 * ⇒ mappa vuota (e lo stato vecchio buttato), cioè si riparte dal contesto completo.
 */
export function getInlineSentState(sessionKey: string, scope: string): ReadonlyMap<string, string> {
  const existing = states.get(sessionKey);
  if (existing?.scope === scope) return existing.sent;
  // After a compaction only the system prompt is certain: its documents are
  // known, the corrected ones are not (an empty hash matches nothing). The
  // same corrected ones are all that is left of an evicted conversation.
  const known = new Map(pinFor(existing, scope)?.hashes);
  for (const slot of correctedSlots(sessionKey, scope)) known.set(slot, "");
  return known;
}

/** The conversation is gone: nothing counts as sent to the next one. */
export function forgetInlineSent(sessionKey: string): void {
  states.delete(sessionKey);
  corrections.delete(sessionKey);
}

/** The system-prompt copy of the shared context for this scope, or undefined when the conversation is new. */
export function getPinnedContext(sessionKey: string, scope: string): string | undefined {
  return pinFor(states.get(sessionKey), scope)?.text;
}

/**
 * Registra lo stato risultante di un turno (`payload.inlineSlots`), sostituendo
 * il precedente — gli slot ritirati sono già assenti dalla lista, quindi escono
 * di conseguenza.
 *
 * Restituisce il ROLLBACK. La marcatura è ottimistica di proposito: `sendChat`
 * risolve a turno avviato, e se l'utente accoda un secondo messaggio prima di
 * allora quello verrebbe composto con la mappa vecchia e riemetterebbe tutto il
 * preambolo. Marcare subito chiude la finestra; il caso speculare — aver marcato
 * qualcosa che non è mai arrivato — lo chiude il rollback, che il chiamante
 * invoca nello stesso ramo in cui dice all'utente che l'invio è fallito.
 */
export function markInlineSent(
  sessionKey: string,
  scope: string,
  slots: { slot: string; hash: string }[],
  pinned?: string,
): () => void {
  const previous = states.get(sessionKey);
  const snapshot: SessionState | undefined = previous
    ? { scope: previous.scope, sent: new Map(previous.sent), pin: previous.pin }
    : undefined;
  const correctionBefore = corrections.get(sessionKey);

  const sent = new Map(slots.map((s) => [s.slot, s.hash]));
  const held = pinFor(previous, scope);
  let pin: PinnedContext | undefined;
  if (held && held.text === pinned) {
    pin = held;
    const changed = [...SHARED_SLOTS].filter((id) => sent.get(id) !== held.hashes.get(id));
    if (changed.length > 0) {
      corrections.set(sessionKey, {
        history: historyOf(scope),
        slots: new Set([...correctedSlots(sessionKey, scope), ...changed]),
      });
    }
  } else if (pinned !== undefined) {
    pin = { text: pinned, hashes: new Map([...sent].filter(([id]) => SHARED_SLOTS.has(id))) };
  }
  // A Map lists keys by insertion: deleting first makes this one the newest.
  states.delete(sessionKey);
  states.set(sessionKey, { scope, sent, pin });

  if (states.size > MAX_TRACKED_SESSIONS) states.delete(states.keys().next().value!);

  return () => {
    states.delete(sessionKey);
    if (snapshot) states.set(sessionKey, snapshot);
    if (correctionBefore) corrections.set(sessionKey, correctionBefore);
    else corrections.delete(sessionKey);
  };
}

/**
 * Sposta lo stato da uno scope all'altro, senza perderlo.
 *
 * Serve al primo turno di ogni sessione CLI. La riga di `claude_code_sessions`
 * NASCE dentro la prima `sendChat` (è `getOrCreateClaudeSessionId`, chiamata
 * durante lo spawn), quindi la route che compone lo scope PRIMA di inviare legge
 * un id che ancora non c'è e marca sotto `(none)#0`. Al turno dopo l'id esiste, lo
 * scope non combacia più e la mappa viene buttata: il preambolo intero riparte una
 * seconda volta e resta nella conversazione CLI per sempre, riletto a ogni
 * chiamata successiva.
 *
 * Ri-chiavare a turno concluso lo evita, ed è legittimo: la CLI identificata da
 * quell'id è esattamente quella che ha appena ricevuto il preambolo.
 *
 * No-op se lo stato non è più sotto `fromScope` — nel frattempo può essere
 * successo di tutto, e in quel caso l'esito giusto è che la mappa venga scartata
 * e il contesto rimandato.
 */
export function rekeyInlineSent(sessionKey: string, fromScope: string, toScope: string): void {
  if (fromScope === toScope) return;
  const existing = states.get(sessionKey);
  if (!existing || existing.scope !== fromScope) return;
  // Ri-chiavare vale SOLO per l'identità della sessione, mai attraverso una
  // compattazione — e l'invariante sta qui, non in un commento al chiamante.
  //
  // `sendChat` risolve a fine turno, mentre un'auto-compattazione arriva a METÀ:
  // ricalcolando lo scope nel `.then` si otteneva `uuid#N+1`, e spostare la mappa
  // là dentro dichiarava «questi slot sono già nella conversazione» su una
  // conversazione che era appena diventata un riassunto. Dal turno dopo il
  // preambolo non ripartiva più — esattamente ciò che il conteggio nello scope
  // esiste per impedire. Se il conteggio è cambiato, non si tocca niente: lo stato
  // resta sotto il vecchio scope e il turno successivo lo scarta, che è l'esito
  // giusto.
  if (compactionPart(fromScope) !== compactionPart(toScope)) return;
  // Only a session born during the turn is followed. A known one that changed is
  // another conversation: a `/clear` can land between the end of the stream and
  // this call, and the new session would be told it already holds the context.
  const from = sessionPart(fromScope);
  if (from !== NO_SESSION && from !== sessionPart(toScope)) return;
  existing.scope = toScope;
  const correction = corrections.get(sessionKey);
  if (correction?.history === historyOf(fromScope)) {
    corrections.set(sessionKey, { ...correction, history: historyOf(toScope) });
  }
}

/** La coda `#<n>` di uno scope. Stringa e non numero: conta solo confrontarla. */
function compactionPart(scope: string): string {
  const i = scope.lastIndexOf("#");
  return i < 0 ? "" : scope.slice(i + 1);
}

/** The CLI session a scope is bound to: what comes before `#<n>`. */
function sessionPart(scope: string): string {
  const i = scope.lastIndexOf("#");
  return i < 0 ? scope : scope.slice(0, i);
}

/** @internal Solo per i test: svuota tutto. */
export function __clearInlineSentStateForTests(): void {
  states.clear();
  corrections.clear();
}
