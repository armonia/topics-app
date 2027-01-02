/**
 * v3 foundations WS-01 — outbound message emit-side validation.
 *
 * The inbound side (chat-ws-inbound, browser-ws-messages) is fully Zod-
 * validated. The outbound side is not — server bugs that emit malformed
 * payloads slip through to clients and surface as runtime parse errors
 * or silent UI breakage.
 *
 * This module is a REGISTRY (not a discriminated union): each well-shaped
 * outbound type gets its own schema. Types not in the registry pass
 * through unchanged — we don't have to migrate everything at once, just
 * accumulate coverage. `validateOutbound(msg)` returns:
 *   - { ok: true }                   when the type has no registered schema
 *   - { ok: true }                   when the schema passes
 *   - { ok: false, error }           when the schema fails (registered + invalid)
 *
 * Use `validateOutbound` in dev mode inside the broadcast helpers to catch
 * server bugs at emit time (closer to the cause than catching them on the
 * client). In production it's a no-op — zero overhead, no behavior change.
 *
 * Adding a new schema: drop another entry in OUTBOUND_SCHEMAS keyed by the
 * type string. The validator picks it up automatically.
 *
 * WHY it lives in `shared/` (3.3, 29/07): until yesterday the client kept a
 * hand-written COPY (`client/src/schemas/ws-inbound.ts`, a subset of the
 * "hand-read" types) with a "KEEP IN SYNC" at the top. Two registries
 * describing the SAME wire diverge by construction: the client validated 26
 * out of 102 and nobody noticed when a field changed server-side. `shared/`
 * is the only folder both TS projects can import without breaking the
 * composite boundary (TS6307), so now the contract is ONE and drift is
 * impossible, not just discouraged.
 *
 * `zod/mini` idiom for the same reason: this module ends up in the client
 * bundle, where the method-heavy variant of zod weighs down the entry
 * chunk. `z.looseObject({...})` is the functional API's `.passthrough()`
 * and `.safeParse` is identical.
 */
import { z } from 'zod/mini';
import { AGENT_ACTIONS } from './agent-action';
import { CLOSE_WAIT_KINDS } from './close-state';
import { welcomeMessageSchema, formatZodIssues } from './ws-handshake';
import { attentionHistorySchema, attentionInitSchema, attentionUpdatedSchema, noticeTestSchema } from './ws-outbound-attention';

/**
 * EVERY cause a turn can end with - this list IS the wire contract.
 *
 * It used to be written twice: here as a `z.enum([...])` with SIX values, and
 * in `server/providers/stop-reason.ts` as a documented union with NINE. The
 * three missing ones - `server-shutdown`, `stall`, `turn-in-flight` - were
 * really being emitted, and every `stream:end` carrying one was rejected as a
 * malformed broadcast: the client never received the end of the turn, so that
 * chat stayed "running" forever. The server log showed it in bursts:
 * "Malformed broadcast - stopCause: Invalid option".
 *
 * Three different ways to leave a dead chat alive, for one copied list. There
 * is one list now, and `stop-reason.ts` checks AT COMPILE TIME that it matches
 * this one both ways: adding a cause over there without adding it here no
 * longer builds.
 */
export const STOP_CAUSES = [
  'user',
  'watchdog',
  'wall-clock',
  'server-shutdown',
  'stall',
  'session-reset',
  'process-died',
  'turn-in-flight',
  'superseded',
  'provider-error',
  'rate-limit',
  'tool-budget',
  // A MODEL REFUSAL IS AN ATTRIBUTED END LIKE THE OTHERS.
  //
  // It was already a `TurnEnd` but stayed outside this list, so its verdict was
  // stored as an error block without `cause`. The banner renders only listed
  // causes, leaving the refusal buried after the tool-call stack.
  //
  // It is not `provider-error`: provider errors are retried, while retrying an
  // identical refusal buys the same result. Retry policy needs this distinction.
  'refusal',
  // Two outages outside the turn, each resumed by itself (server/providers/stop-reason.ts).
  'api-unavailable',
  'broker-died',
] as const;


// ---- Connection lifecycle --------------------------------------------------

const connectedSchema = z.object({
  type: z.literal('connected'),
  clientId: z.string(),
});

const pongSchema = z.object({
  type: z.literal('pong'),
});

// Sent to every socket as the graceful shutdown begins (a deploy or a
// restart): the client can then say «the server is restarting» for the outage
// that follows, instead of a generic «reconnecting».
const serverRestartingSchema = z.object({
  type: z.literal('server:restarting'),
});

// ---- Dashboard ---------------------------------------------------------------

const dashboardUpdatedSchema = z.object({
  type: z.literal('dashboard:updated'),
});

// ---- Stream lifecycle ------------------------------------------------------

const streamEndSchema = z.object({
  type: z.literal('stream:end'),
  sessionKey: z.string(),
  // Present on normal completion and on error-with-partial finalisation; ABSENT
  // on the abort / timeout / stale-watchdog paths (a `user_abort` or
  // `stale_timeout` stream:end has no assistant message id to point at). The
  // client handler keys entirely off `sessionKey` and never reads `messageId`,
  // so requiring it here flagged EVERY abort/timeout broadcast as "malformed"
  // (a dev-only warning — the message was still delivered) even though those
  // shapes are correct. Optional + the known companion fields below make the
  // schema a faithful contract of what the server actually emits.
  messageId: z.optional(z.string()),
  // Il turno è stato fermato PRIMA che il modello producesse qualcosa, e il
  // segnaposto vuoto è stato cancellato invece che finalizzato: chi ha questa
  // riga in pagina deve toglierla, o gli resta una bolla vuota che il server non
  // ha più (e che sparirebbe solo al reload). Vedi `shared/empty-turn.ts`.
  discardedMessageId: z.optional(z.string()),
  topicId: z.optional(z.string()),
  reason: z.optional(z.string()),
  latencyMs: z.optional(z.number()),
  usagePromptTokens: z.optional(z.number()),
  usageCompletionTokens: z.optional(z.number()),
  costCents: z.optional(z.number()),
  /** Estimated points of an account's week (100 = the whole week); absent when the quota history cannot tell. */
  quotaPct: z.optional(z.number()),
  // Il modello del turno, accanto al costo che ha prodotto. Va sul filo per la
  // stessa ragione per cui ci va lo scorporo della cache: la UI mostra il piede
  // del messaggio appena il turno finisce, senza rileggere la history. Assente
  // quando il provider non riporta l'usage.
  model: z.optional(z.string()),
  // Lo SCORPORO di `usagePromptTokens`: quanta parte era cache. Il totale da solo
  // dice quanto è costato il turno, non cosa l'ha reso costoso — e in un turno
  // agentico lungo la cache riletta è la voce schiacciante. Quote DISGIUNTE, come
  // in usage/pricing.ts: prompt = fresh + read + creation + creation1h, e
  // `cacheCreationTokens` NON include `cacheCreation1hTokens`.
  // Assenti (non zero) quando il provider non riporta l'usage: "non lo sappiamo" e
  // "misurato, nessuna cache" restano due cose diverse.
  cacheReadTokens: z.optional(z.number()),
  cacheCreationTokens: z.optional(z.number()),
  cacheCreation1hTokens: z.optional(z.number()),
  // PERCHÉ il turno è finito, col vocabolario di ACP (server/providers/stop-reason).
  // Assente quando lo stream è finito in errore: `error` non è una ragione ACP.
  stopReason: z.optional(z.enum(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])),
  // CHI l'ha fermato — `cancelled` da solo non distingue lo stop dell'umano dal
  // nostro watchdog, e a valle sono due politiche opposte.
  stopCause: z.optional(z.enum(STOP_CAUSES)),
  // Marcatore POSITIVo di fine PULITA (`end_turn`, turno non vuoto): lo legge la
  // push di fine risposta (server/push-triggers) per non annunciare "risposta
  // pronta" su un turno morto. `dispatched` = turno d'agente guidato dalla board
  // (escluso dalla push). Vedi server/push-triggers.ts.
  completed: z.optional(z.boolean()),
  dispatched: z.optional(z.boolean()),
  // The turn DIED and this is the notice it left in the chat (provider error,
  // retries exhausted, watchdog, empty reply). Travels with `reason: 'error'`
  // so the failure push (server/push-triggers, `chat-error`) can say what
  // happened without re-reading the row. Absent on a clean end.
  error: z.optional(z.string()),
  // The work the turn left running, counted as the attention state counts it
  // (`attentionBackground`: live tasks, the wake on its way, non-recurring
  // crons). A turn with `count > 0` is not a finished turn (ATTN-02).
  background: z.optional(z.object({ count: z.number(), kinds: z.array(z.string()) })),
});

// ---- Coordination broadcasts (mirrors of inbound) --------------------------

const typingBroadcastSchema = z.object({
  type: z.literal('typing'),
  topicId: z.string(),
  clientId: z.string(),
  text: z.string(),
});

const dragStartBroadcastSchema = z.object({
  type: z.literal('drag:start'),
  topicId: z.string(),
  sourceWindowId: z.string(),
});

const dragEndBroadcastSchema = z.object({
  type: z.literal('drag:end'),
  topicId: z.string(),
  sourceWindowId: z.string(),
});

const dragAcceptedBroadcastSchema = z.object({
  type: z.literal('drag:accepted'),
  topicId: z.string(),
  targetWindowId: z.string(),
  sourceWindowId: z.optional(z.string()),
});

// ---- Cross-window presence -------------------------------------------------

// Full-list snapshot of every window that has declared presence, plus the
// topics each holds. Broadcast to all sockets on hello / presence:announce /
// socket-close; the client projects it into "open in another window" markers.
const presenceWindowsBroadcastSchema = z.object({
  type: z.literal('presence:windows'),
  windows: z.array(
    z.object({
      windowId: z.string(),
      clientId: z.string(),
      windowLabel: z.optional(z.string()),
      detached: z.optional(z.boolean()),
      topicIds: z.array(z.string()),
      focusedTopicId: z.optional(z.string()),
      // Every tab the window holds, not just its chats — what the sidebar's
      // "Finestre" section groups. Optional: a window running an older client
      // announces none, and the row falls back to its topics.
      tabs: z.optional(z.array(z.object({
        id: z.string(),
        type: z.string(),
        title: z.optional(z.string()),
      }))),
    }),
  ),
});

// ---- Topic lifecycle -------------------------------------------------------

const topicSwitchSchema = z.object({
  type: z.literal('topic:switch'),
  fromTopicId: z.string(),
  // The originating stream's session key — the client uses isOwnStream() on
  // this to scope the open+focus side-effect to ONLY the window that drove the
  // switch (without it, every connected client steals focus). Mirrors the
  // fromSessionKey already carried by topic:switch:complete.
  fromSessionKey: z.string(),
  toTopicId: z.string(),
  toSessionKey: z.string(),
});

/**
 * Topic events carry a `topic` object whose shape evolves frequently
 * (Topic type lives across many migrations). We validate the WRAPPER —
 * type + topic-must-be-object-with-id — and accept any additional fields
 * inside topic. When a canonical Topic Zod schema lands, swap the
 * `z.looseObject` for the strict reference here.
 */
const topicObjectShape = z.looseObject({ id: z.string() });

const topicCreatedSchema = z.object({
  type: z.literal('topic:created'),
  topic: topicObjectShape,
});

const topicUpdatedSchema = z.object({
  type: z.literal('topic:updated'),
  topic: topicObjectShape,
  /** Rows of the chat changed out of band: the open windows read the thread
   *  again even if they read it a moment ago (`threadChangedFrame`). */
  threadChanged: z.optional(z.boolean()),
});

const topicArchivedSchema = z.object({
  type: z.literal('topic:archived'),
  topic: topicObjectShape,
});

/** «Delete forever»: the chat is gone, every window drops it and what it cached of it. */
const topicDeletedSchema = z.looseObject({
  type: z.literal('topic:deleted'),
  topicId: z.string(),
  sessionKey: z.string(),
});

const topicSwitchCompleteSchema = z.looseObject({
  type: z.literal('topic:switch:complete'),
});

// ---- Worktree events -------------------------------------------------------

const worktreeObjectShape = z.looseObject({ id: z.string() });

const worktreeNewSchema = z.looseObject({
  type: z.literal('worktree:new'),
  worktree: worktreeObjectShape,
  payload_version: z.optional(z.number()),
});

const worktreeUpdatedSchema = z.looseObject({
  type: z.literal('worktree:updated'),
  worktree: worktreeObjectShape,
  payload_version: z.optional(z.number()),
});

const worktreeDeletedSchema = z.looseObject({
  type: z.literal('worktree:deleted'),
  worktree: z.looseObject({ id: z.string() }),
  payload_version: z.optional(z.number()),
});

// ---- UI state events -------------------------------------------------------

const uiStateUpdatedSchema = z.looseObject({
  type: z.literal('ui-state:updated'),
  key: z.string(),
  value: z.unknown(),
  payload_version: z.optional(z.number()),
  server_seq: z.optional(z.number()),
  sourceClientId: z.optional(z.string()),
});

const uiStatePatchSchema = z.looseObject({
  type: z.literal('ui-state:patch'),
  sourceClientId: z.optional(z.string()),
  entries: z.array(z.unknown()),
});

// ---- Provider snapshot -----------------------------------------------------

const providersSnapshotSchema = z.looseObject({
  type: z.literal('providers:snapshot'),
  snapshot: z.unknown(), // Provider snapshot shape varies; keep loose.
});

// ---- Stream catchup --------------------------------------------------------

const streamCatchupSchema = z.looseObject({
  type: z.literal('stream:catchup'),
  sessionKey: z.string(),
  messageId: z.string(),
  // The wait the turn is in when this client attaches. `stream:retry` and
  // `stream:slow` are broadcast once, when the wait starts; a client that
  // connects during a backoff would otherwise see a moving ring and
  // "elaborando" for 30 s. Absent = the turn is flowing. Same fields as the
  // `stream:retry` frame, plus `at` (epoch ms) so the remaining delay can be
  // computed; `slow` mirrors `stream:slow`, and `stream:resumed` clears both.
  retry: z.optional(z.object({
    attempt: z.number(),
    maxAttempts: z.number(),
    delayMs: z.number(),
    reason: z.string(),
    at: z.number(),
  })),
  slow: z.optional(z.boolean()),
  // A turn re-adopted after a restart: the frame replaces the bubble, its
  // empty fields included (`ActiveStream.replayedBlocks`).
  reattached: z.optional(z.boolean()),
}); // toolCalls, blocks, content, thinking, isThinking are optional rich fields.

// ---- Project events --------------------------------------------------------

const projectObjectShape = z.looseObject({ id: z.string() });

const projectNewSchema = z.looseObject({
  type: z.literal('project:new'),
  project: projectObjectShape,
  payload_version: z.optional(z.number()),
});

const projectArchivedSchema = z.looseObject({
  type: z.literal('project:archived'),
  project: projectObjectShape,
  payload_version: z.optional(z.number()),
});

const projectUpdatedSchema = z.looseObject({
  type: z.literal('project:updated'),
  project: projectObjectShape,
  payload_version: z.optional(z.number()),
});

const projectDeletedSchema = z.looseObject({
  type: z.literal('project:deleted'),
  project: z.looseObject({ id: z.string() }),
  payload_version: z.optional(z.number()),
});

/** The sidebar's folders changed: no name, no path; a window reads its own view. */
const sidebarFoldersUpdatedSchema = z.looseObject({
  type: z.literal('sidebar-folders:updated'),
});

// ---- Error envelope --------------------------------------------------------

const errorMessageSchema = z.looseObject({
  type: z.literal('error'),
  message: z.string(),
});

// ---- Welcome (v3 WS-02 handshake echo on outbound side) --------------------
// Reuse the canonical handshake schema (same project — no TS6307) so the
// outbound guard can't drift from the source-of-truth welcome shape.

// ---- (the "agent" frame family is gone) -----------------------------------
//
// Profiles, assignments, heartbeats, escalations and the gateway session
// roster all broadcast under `agent:*` / `agents:*`. None of it exists any
// more: an agent is a provider you picked, and the sub-agents a turn spawns
// are terminal sessions with a `parentSessionKey` (SubAgentsStrip), which ride
// the `terminal:*` frames like everything else.

// ---- Stream cluster (server → client message streaming) -------------------

const streamStartSchema = z.looseObject({
  type: z.literal('stream:start'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  // `.min(1)`, non solo `string`: la stringa vuota passava, e a valle il client
  // ci vedeva un valore mancante e coniava un id locale — cioe' la riga in DB e
  // la bolla a schermo con due nomi diversi, che e' il difetto che questo campo
  // esiste per impedire. Il posto per rifiutarla e' la porta, non il chiamante.
  messageId: z.string().check(z.minLength(1)),
  /**
   * Il turno non comincia: RIPRENDE. `messageId` punta a una bolla che il
   * client ha già piena — quella di prima del riavvio — e il replay sta per
   * ridettarla da capo. Chi la vede la svuota adesso, o le delta si sommano a
   * quello che c'è e il testo esce doppio.
   *
   * Prima questo azzeramento si faceva cancellando il corpo della riga in DB, e
   * bastava che la riadozione morisse prima di rimetterlo a posto per perderlo
   * per sempre. La vista si può rifare; il record no.
   */
  reattached: z.optional(z.boolean()),
  /**
   * NOBODY ASKED FOR THIS TURN: the boot resumed it.
   *
   * `lib/ripresa-boot.ts` resends the last user message of a turn its own
   * restart had cut. On the wire that is an ordinary turn, and the chat that
   * still shows the amber "Response interrupted ... Retry" banner has no way
   * to tell it apart from silence: for a long turn that is a minute in which
   * the only visible advice is to press Retry, which buys a SECOND turn.
   *
   * The value names the author instead of being a bare flag: a turn a person
   * resumed by pressing Retry is not this case, and never will be.
   */
  resumedBy: z.optional(z.literal('server')),
  /** A woken turn's `woken` blocks: the bubble opens with them, as its row does. */
  banners: z.optional(z.array(z.looseObject({ kind: z.literal('woken') }))),
});

const streamContentChunkSchema = z.looseObject({
  type: z.literal('stream:content_chunk'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  content: z.string(), messageId: z.optional(z.string()), end: z.optional(z.number()), // its row, and where it ends in that row's text (UTF-16 units)
});

const streamThinkingStartSchema = z.looseObject({
  type: z.literal('stream:thinking_start'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

const streamThinkingEndSchema = z.looseObject({
  type: z.literal('stream:thinking_end'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

const streamThinkingChunkSchema = z.looseObject({
  type: z.literal('stream:thinking_chunk'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()), messageId: z.optional(z.string()), end: z.optional(z.number()), // the same, in the row's reasoning
});

/**
 * Contesto reale del modello dopo una chiamata (1b.5), nella forma standard
 * `usage_update` di ACP (3.1). Il blocco `usage` è l'oggetto ACP LETTERALE —
 * si inoltra senza tradurlo — e `used`/`size` sono obbligatori lì dentro:
 * è ciò che impedisce a un provider di mandare metà del rapporto e lasciare
 * la UI a indovinare il denominatore. Costruito in `usage/usage-update.ts`,
 * mai a mano. Fuori dal blocco resta solo la nostra presentazione.
 */
const streamContextSchema = z.looseObject({
  type: z.literal('stream:context'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  usage: z.object({
    sessionUpdate: z.literal('usage_update'),
    used: z.number(),
    size: z.number(),
    cost: z.optional(z.object({ amount: z.number(), currency: z.string() })),
  }),
  percent: z.number(),
  level: z.enum(['ok', 'warn', 'critical']),
  estimated: z.boolean(),
  model: z.optional(z.string()),
});

/**
 * Il CONSUMO del turno mentre cresce (live). Fratello di `stream:context`, e la
 * differenza fra i due e' tutta:
 *   - `stream:context` = il SERBATOIO. Quanto e' grande il prompt che il modello ha
 *     appena visto; sale e SCENDE con le compattazioni.
 *   - `stream:usage`   = la BOLLETTA. Quanto ha consumato il turno finora; solo
 *     cresce, e a fine turno coincide con i totali di `stream:end`.
 *
 * Prima esisteva solo il primo, e i numeri di consumo arrivavano una volta sola
 * alla fine: durante un turno agentico da otto tool call non si vedeva muovere
 * niente. Emesso a ogni chiamata al modello, con i totali GIA' accumulati dal
 * server — il client non somma, mostra.
 *
 * `calls` e' quante chiamate al modello sono state fatte nel turno: e' il numero
 * che spiega perche' il totale letto supera la finestra di contesto (lo stesso
 * prompt riletto N volte), e senza di lui il conteggio sembra rotto.
 *
 * Quote disgiunte come altrove: promptTokens = fresco + cacheRead +
 * cacheCreation + cacheCreation1h.
 */
const streamUsageSchema = z.looseObject({
  type: z.literal('stream:usage'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  /** Chiamate al modello nel turno finora. */
  calls: z.number(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheCreation1hTokens: z.number(),
  /** Costo stimato finora in centesimi, quando il modello e' tariffabile. */
  costCents: z.optional(z.number()),
  quotaPct: z.optional(z.number()),
  model: z.optional(z.string()),
});

const streamErrorSchema = z.looseObject({
  type: z.literal('stream:error'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  error: z.string(),
});

const streamSlowSchema = z.looseObject({
  type: z.literal('stream:slow'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

const streamResumedSchema = z.looseObject({
  type: z.literal('stream:resumed'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

// The turn is alive: the stale-stream sweep found it silent and asked its child,
// which answered. A client that had settled this turn lights it again.
const streamAliveSchema = z.looseObject({
  type: z.literal('stream:alive'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  messageId: z.string().check(z.minLength(1)),
});

// The provider's API call failed transiently and the turn is waiting to try it
// again. Transient like `stream:slow`: `stream:resumed` clears it when data
// flows again, and the end of the turn clears everything.
const streamRetrySchema = z.looseObject({
  type: z.literal('stream:retry'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  /** The attempt that just failed, 1-based. */
  attempt: z.number(),
  maxAttempts: z.number(),
  /** Wait before the next attempt, in milliseconds. */
  delayMs: z.number(),
  /** Short cause, e.g. `API 529`, `stream overloaded_error`, `network`. */
  reason: z.string(),
});

// Il turno ha compattato il contesto. Emesso DUE volte per lo stesso marker:
// la prima quando la compattazione avviene (`preTokens`), la seconda quando il
// risultato successivo rivela la dimensione post (`postTokens` riempito da
// backfillPostTokens) — stesso `markerId`, il divider si aggiorna in loco.
const streamCompactionSchema = z.looseObject({
  type: z.literal('stream:compaction'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  markerId: z.string(),
  // Il marker è ancorato DOPO questo messaggio; null quando la compattazione
  // cade a inizio thread (nessun messaggio precedente a cui appenderlo).
  afterMessageId: z.nullable(z.string()),
  trigger: z.enum(['auto', 'manual', 'unknown']),
  preTokens: z.optional(z.number()),
  postTokens: z.optional(z.number()),
  createdAt: z.string(),
});

/**
 * The answer of a command, for the chat's command card (CMDUI-04): the CLI's
 * own words for a local command, and `/compact`'s outcome. Never saved: it is
 * a state of the screen, gone on reload.
 */
const streamCommandAnswerSchema = z.looseObject({
  type: z.literal('stream:command-answer'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  command: z.string(),
  text: z.string(),
  outcome: z.optional(z.looseObject({ ok: z.boolean(), error: z.optional(z.string()) })),
});

// What a topic's agent is doing now, one word (`shared/agent-action.ts`). The
// stream frames that say it are topic-class and reach only the windows holding
// that topic; this one is GLOBAL and sent only when the action changes, so the
// board, the sidebar, the folders and the tray can draw the same movement.
const streamActionSchema = z.looseObject({
  type: z.literal('stream:action'),
  sessionKey: z.string(),
  topicId: z.string(),
  action: z.enum(AGENT_ACTIONS),
  // The running tool's name, when the action is a tool's: a wait on work is told by it.
  tool: z.optional(z.string()),
});

const streamToolCallSchema = z.looseObject({
  type: z.literal('stream:tool_call'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  toolCall: z.looseObject({ id: z.string() }),
});

const streamToolDetailSchema = z.looseObject({
  type: z.literal('stream:tool_detail'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

const streamToolResultSchema = z.looseObject({
  type: z.literal('stream:tool_result'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

const streamToolUpdateSchema = z.looseObject({
  type: z.literal('stream:tool_update'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

// Il costo/token di UNA azione (tool call), attribuito dalla chiamata che l'ha
// decisa. Distinto da `stream:usage` (totale del turno): patcha la singola riga
// del tool. Arriva mentre il tool è ancora running.
const streamToolUsageSchema = z.looseObject({
  type: z.literal('stream:tool_usage'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  toolCallId: z.string(),
  tokens: z.optional(z.number()),
  costCents: z.optional(z.number()),
});

const streamToolUserInputRequiredSchema = z.looseObject({
  type: z.literal('stream:tool_user_input_required'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
});

/**
 * Un permesso NON è una domanda, e ha il suo evento: `toolCallId` è la riga già
 * a schermo, `request` dice cosa la CLI vuole poter fare. Prima passava per
 * `tool_user_input_required` con uno schema di domande dentro, e la decisione
 * tornava indietro come testo dentro una mappa di risposte.
 */
const streamToolPermissionRequiredSchema = z.looseObject({
  type: z.literal('stream:tool_permission_required'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  toolCallId: z.string(),
  request: z.looseObject({
    toolName: z.string(),
    requestedAt: z.number(),
  }),
});

/**
 * La decisione presa. Simmetrico a `…_required`, e non un `stream:tool_update`
 * nudo: quell'evento porta solo `partialResult`, quindi un client che lo
 * riceveva non aveva modo di sapere COSA era stato deciso — il pannello
 * spariva e al suo posto non restava niente finché non ricaricavi.
 */
const streamToolPermissionResolvedSchema = z.looseObject({
  type: z.literal('stream:tool_permission_resolved'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  toolCallId: z.string(),
  outcome: z.looseObject({
    decision: z.string(),
    decidedAt: z.string(),
    // Chi ha deciso. C'è solo su `allow_free`, l'unica decisione che cambia il
    // regime della sessione e quindi l'unica che qualcuno andrà a chiedere «e
    // chi è stato?».
    actor: z.optional(z.string()),
  }),
});

// ---- Message cluster (legacy + new) ---------------------------------------

const messageLegacySchema = z.looseObject({
  type: z.literal('message'),
  sessionKey: z.string(),
  message: z.looseObject({ id: z.string() }),
});

const messageNewSchema = z.looseObject({
  type: z.literal('message:new'),
  topicId: z.optional(z.string()),
  sessionKey: z.string(),
  role: z.string(),
  messageId: z.string(),
  content: z.string(),
  preview: z.optional(z.string()),
  blocks: z.optional(z.array(z.looseObject({ kind: z.string() }))),
});

const messageMediaSchema = z.looseObject({
  type: z.literal('message:media'),
  sessionKey: z.string(),
  topicId: z.optional(z.string()),
  media: z.unknown(),
});
const messageUnheldSchema = z.looseObject({ type: z.literal('message:unheld'), sessionKey: z.string(), messageId: z.string() });

// ---- Misc / domain-specific outbound --------------------------------------

const browserNavigateSchema = z.looseObject({
  type: z.literal('browser:navigate'),
  topicId: z.string(),
  url: z.string(),
  // Browser-pane contextId the client must register the native CDP target under
  // (== resolveContextIdForTopic(topic), i.e. topic.id). Without it the chat pane
  // registered under a random id that never matched the agent's contextId, so
  // every browser_* tool fell back to an invisible Playwright phantom. Optional
  // for back-compat with older clients/messages — omit, never send null.
  contextId: z.optional(z.string()),
  // The chat whose window shows this browser when it is not `topicId`: a
  // spawned child's page goes into the window of the chat that spawned it.
  hostTopicId: z.optional(z.string()),
});

// Fallback open: when open_browser_pane's normal broadcast mounted no visible
// pane (the spawner terminal/topic isn't a rendered tab), the server asks the
// primary window to force a visible browser pane open under `contextId`.
const browserForceOpenSchema = z.looseObject({
  type: z.literal('browser:force-open'),
  contextId: z.string(),
  url: z.string(),
  hostTopicId: z.optional(z.string()),
});

// An agent-owned chat opened a page: clients file it in the window of
// `hostTopicId`, and never mount a pane for it.
const browserFileSheetSchema = z.looseObject({
  type: z.literal('browser:file-sheet'),
  contextId: z.string(),
  url: z.string(),
  hostTopicId: z.string(),
});

// Remote pane close (close_browser_pane MCP tool / REST): whichever window
// renders `browser:<contextId>` closes it through its normal close flow (X
// button semantics — tombstone, persist, native teardown). Server-side state
// edits can't do this: live clients re-persist their in-memory layout and
// clobber the removal, so the CLIENT must originate the close.
const browserClosePaneSchema = z.looseObject({
  type: z.literal('browser:close-pane'),
  contextId: z.string(),
  closeSheet: z.optional(z.boolean()),
  hostTopicId: z.optional(z.string()),
});

// Remote pane focus (browser_focus_tab MCP tool / REST): whichever window
// renders `browser:<contextId>` brings that tab to the front. Same client-
// originated model as close-pane — tab activation is device-local UI state, so
// the CLIENT applies it; non-owning windows no-op (idempotent broadcast).
const browserFocusPaneSchema = z.looseObject({
  type: z.literal('browser:focus-pane'),
  contextId: z.string(),
});

// An agent hit a login wall (request_login): the tab is raised and, when asked,
// shown in a detached window so the person notices it.
const browserLoginRequestSchema = z.looseObject({
  type: z.literal('browser:login-request'),
  contextId: z.string(),
  url: z.string(),
  detached: z.boolean(),
  topicId: z.optional(z.string()),
});

// The wait on a detached login ended (signed in, or the 30 minutes ran out):
// the window holding the topic brings it back to the main window.
const browserLoginDoneSchema = z.looseObject({
  type: z.literal('browser:login-done'),
  contextId: z.string(),
  topicId: z.string(),
  reason: z.enum(['logged_in', 'timeout']),
});

// Apertura ACCANTO a una pane esistente: un terminale Claude Code ha chiamato
// open_browser_pane, e il browser va messo di fianco a CHI l'ha aperto (la
// chat passa invece dal `browser:navigate` mirato al topic). `paneId` è la
// pane del terminale (`terminal:<sessionId>`); qualunque layout la renda —
// standalone o dentro un progetto — apre il browser lì.
const browserOpenNearPaneSchema = z.looseObject({
  type: z.literal('browser:open-near-pane'),
  paneId: z.string(),
  // contextId deterministico (`term-<terminalId>`) sotto cui la pane registra
  // il target nativo: è ciò che permette al terminale di GUIDARE la stessa
  // pane, non solo di aprirla. Assente → il singleton sceglie un id.
  contextId: z.optional(z.string()),
  url: z.string(),
});

// Browser di proprietà del TASK (dietro TOPICS_TASK_BROWSER): i layout globali
// ignorano di proposito questo frame, così la tab non finisce nel pane-store
// condiviso — la consuma solo il gruppo in-drawer del task.
// `title` è il NOME che l'agente ha prescritto alla tab (il manifesto), assente
// quando non ne ha dato uno — allora l'etichetta resta il titolo della pagina.
const browserOpenTaskTabSchema = z.looseObject({
  type: z.literal('browser:open-task-tab'),
  taskId: z.string(),
  contextId: z.string(),
  url: z.string(),
  title: z.optional(z.string()),
});

// "Porta in primo piano la pane di questo topic". `projectPath` arriva inline
// (invece di leggerlo dal topic) così il client non deve aspettare che atterri
// un `topic:updated` precedente per sapere dentro quale progetto annidarlo.
const paneFocusSuggestSchema = z.looseObject({
  type: z.literal('pane:focus-suggest'),
  topicId: z.string(),
  taskId: z.optional(z.string()),
  projectPath: z.optional(z.string()),
});

const clearSchema = z.looseObject({
  type: z.literal('clear'),
});

const cronUpdatedSchema = z.looseObject({
  type: z.literal('cron:updated'),
  jobs: z.array(z.unknown()),
});

// A project's channel moved (server/lib/channel-live.ts): no content, each window asks for the channels it may see.
const channelsChangedSchema = z.looseObject({
  type: z.literal('channels:changed'),
  at: z.number(),
});

// Live hub data (server/lib/hub-live.ts): one topic per frame, either the
// hub's JSON or the reason it could not be read. Never both.
const hubLiveSchema = z.looseObject({
  type: z.literal('hub:live'),
  topic: z.enum(['pace', 'mac', 'services', 'attesa', 'alerts', 'gates', 'automations', 'projects', 'forecast', 'pc']), // allow-italian: hub topic names
  data: z.optional(z.unknown()),
  error: z.optional(z.string()),
  down: z.optional(z.literal(true)),
  at: z.number(),
});

const gatewayStatusSchema = z.looseObject({
  type: z.literal('gateway:status'),
});

const machineShape = z.looseObject({ id: z.string() });

// The boot wait of a returning primary (track T9): sent when it starts and when it ends.
const primaryHoldSchema = z.looseObject({
  type: z.literal('primary:hold'),
  hold: z.looseObject({ active: z.boolean() }),
});

/** The key the app signs the person's actions with changed: fingerprints only, never the key itself. */
const personKeyChangedSchema = z.looseObject({
  type: z.literal('person-key:changed'),
  from: z.nullable(z.string()),
  to: z.nullable(z.string()),
});

/** A new key waits for the paired phone to approve its fingerprint (macOS root anchor): never the key itself. */
const personKeyEnrollRequestedSchema = z.looseObject({
  type: z.literal('person-key:enroll-requested'),
  fingerprint: z.string(),
  /** Absent for the Mac's key (the phone approves); `passkey` for the phone's passkey (the Mac approves). */
  kind: z.optional(z.literal('passkey')),
});

const machineUpdatedSchema = z.looseObject({
  type: z.literal('machine:updated'),
  machine: machineShape,
});

const machineUpsertedSchema = z.looseObject({
  type: z.literal('machine:upserted'),
  machine: machineShape,
});

// La DELETE manda solo `{ id }` dentro `machine` — l'helper `emit` del router
// impacchetta sempre il payload sotto la stessa chiave, quindi la forma sul
// filo resta identica agli altri due eventi machine:*.
const machineDeletedSchema = z.looseObject({
  type: z.literal('machine:deleted'),
  machine: machineShape,
});

const memoryUpdatedSchema = z.looseObject({
  type: z.literal('memory:updated'),
  scope: z.string(),
  topicId: z.optional(z.string()),
});

// Il goal di una topic è cambiato (3.4). Payload GRASSO — il goal intero, passi
// compresi — di proposito: è un oggetto piccolo che cambia raramente, e mandare
// solo l'id costringerebbe ogni finestra aperta a una GET per un dato che
// avevamo già in mano. `goal: null` è lo stato legittimo «non ce n'è uno
// attivo», e serve a spegnere la barra senza inventarsi un evento a parte.
const goalUpdatedSchema = z.looseObject({
  type: z.literal('goal:updated'),
  topicId: z.string(),
  goal: z.nullable(
    z.looseObject({
      id: z.string(),
      topicId: z.string(),
      content: z.string(),
      status: z.enum(['active', 'achieved', 'abandoned']),
      createdBy: z.enum(['human', 'agent']),
      createdAt: z.string(),
      closedAt: z.nullable(z.string()),
      steps: z.array(
        z.looseObject({
          id: z.string(),
          goalId: z.string(),
          position: z.number(),
          content: z.string(),
          status: z.enum(['pending', 'in_progress', 'completed']),
          updatedAt: z.string(),
        }),
      ),
    }),
  ),
});

// The questions an agent pinned above a chat changed: the whole open list, so a window needs no GET.
const openQuestionsUpdatedSchema = z.looseObject({
  type: z.literal('open-questions:updated'),
  topicId: z.string(),
  questions: z.array(
    z.looseObject({
      id: z.string(),
      topicId: z.string(),
      question: z.string(),
      class: z.optional(z.string()),
      images: z.optional(z.array(z.string())),
      options: z.array(z.looseObject({ label: z.string(), description: z.optional(z.string()), recommended: z.optional(z.boolean()), image: z.optional(z.string()) })),
      createdAt: z.string(),
    }),
  ),
});

// The close verdict of a chat changed: whole, so a window needs no GET. Null when the chat has none any more.
const closeStateUpdatedSchema = z.looseObject({
  type: z.literal('close-state:updated'),
  topicId: z.string(),
  state: z.nullable(
    z.looseObject({
      phase: z.enum(['closable', 'waiting', 'undeclared', 'working']),
      waits: z.array(z.looseObject({ key: z.string(), kind: z.enum(CLOSE_WAIT_KINDS), label: z.string() })),
      handoff: z.nullable(z.looseObject({ topicId: z.string(), name: z.string() })),
      followUp: z.optional(z.literal('missing')),
    }),
  ),
});

const openProjectSchema = z.looseObject({
  type: z.literal('open-project'),
  projectPath: z.string(),
});

const openTabSchema = z.looseObject({
  type: z.literal('open-tab'),
  path: z.string(),
});

const topicsReorderedSchema = z.looseObject({
  type: z.literal('topics:reordered'),
  order: z.array(z.string()),
});

const uiStateInitSchema = z.looseObject({
  type: z.literal('ui-state:init'),
  data: z.unknown(),
  meta: z.optional(z.unknown()),
});

const scriptsOutputSchema = z.looseObject({
  type: z.literal('scripts:output'),
});

const scriptsUpdatedSchema = z.looseObject({
  type: z.literal('scripts:updated'),
});

const terminalSessionsSchema = z.looseObject({
  type: z.literal('terminal:sessions'),
  // Un `sessions: []` va creduto? Il server risponde/trasmette anche prima che
  // `reconcileSessions` abbia finito, quindi un roster vuoto puo' significare
  // "non lo so ancora". Facoltativo: i bundle vecchi non lo mandano, e chi lo
  // riceve assente deve trattarlo come "non lo so". Vedi client/src/hooks/rosterTrust.ts.
  reconciled: z.optional(z.boolean()),
});

// Battito di attività per sessione pty, tracciato sul percorso dati centrale:
// copre OGNI sessione, montata o no. `finished` marca la transizione
// attivo→inattivo (turno concluso) ed è ciò che alza la notifica.
const terminalActivitySchema = z.looseObject({
  type: z.literal('terminal:activity'),
  id: z.string(),
  busy: z.boolean(),
  finished: z.optional(z.boolean()),
  kind: z.optional(z.enum(['shell', 'claude-code', 'claude-code-team'])),
});

// ---- Board / task cluster --------------------------------------------------

// La riga completa del task. Come per topic/machine/project teniamo obbligatorie
// solo le colonne su cui il client indicizza davvero (id per la mappa, projectId
// per il filtro di board, status per la colonna kanban): il resto passa, così
// una colonna nuova sul server non fa fallire la validazione di un client vecchio.
const taskObjectShape = z.looseObject({
  id: z.string(),
  projectId: z.string(),
  status: z.string(),
});

const taskCreatedSchema = z.looseObject({
  type: z.literal('task:created'),
  projectId: z.string(),
  task: taskObjectShape,
});

const taskUpdatedSchema = z.looseObject({
  type: z.literal('task:updated'),
  projectId: z.string(),
  task: taskObjectShape,
});

/** A big card's forecast changed. `forecast` is the body of `GET /api/plan/forecast` (`shared/plan-forecast.ts`). */
const planForecastSchema = z.looseObject({
  type: z.literal('plan:forecast'),
  projectId: z.string(),
  title: z.string(),
  forecast: z.looseObject({ computedAt: z.string(), failed: z.boolean() }),
});

/** A comment was written on a version: its panel reads the conversation again. */
const planCommentSchema = z.looseObject({
  type: z.literal('plan:comment'),
  projectId: z.string(),
  title: z.string(),
});

/** A wait for a mail was made, withdrawn or answered: the screens that show waits read them again. */
const mailWaitChangedSchema = z.looseObject({
  type: z.literal('mail-wait:changed'),
  waitId: z.string(),
});

/** A wait for a file, a process or a launchd job was made or ended: the screens that show waits read them again. */
const localWaitChangedSchema = z.looseObject({
  type: z.literal('local-wait:changed'),
  waitId: z.string(),
});

const taskDeletedSchema = z.looseObject({
  type: z.literal('task:deleted'),
  projectId: z.string(),
  taskId: z.string(),
  /**
   * L'INTERO sottoalbero archiviato (root compresa): archiviare un task
   * archivia in cascata i suoi sottotask, e chi tiene stato per-task deve
   * dimenticarli tutti, non solo la root. Oggi lo usa il client per buttare via
   * `task-browser-tabs:<id>` / `task-browser-layout:<id>` dalla sua cache
   * (`useTaskBrowserTabsSync`): il server ha appena cancellato quelle righe, e
   * un client che se le ricorda le ri-PUTterebbe al primo debounce.
   * Assente ⇒ ricadi su `[taskId]`.
   */
  taskIds: z.optional(z.array(z.string())),
});

// Il fronte "task ENTRATO in review", emesso IN AGGIUNTA a `task:updated` e solo
// sulla transizione: è il segnale di fine-lavoro che alza il banner OS e la
// web-push, senza dipendere dall'inferenza fragile sulla sessione idle.
const taskReviewReadySchema = z.looseObject({
  type: z.literal('task:review-ready'),
  projectId: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  reason: z.optional(z.string()),
  // La domanda pendente dell'agente, quando la consegna È una domanda. Viaggia
  // QUI e non la si va a cercare dopo: è il dato che trasforma il banner in una
  // risposta (le opzioni diventano i tasti — shared/notify-actions), e chi lo
  // legge sono due superfici che non possono interrogare il DB (il service
  // worker della push) o che pagherebbero un fetch in più per ogni consegna
  // (il notificatore del client).
  // NULLABLE e non semplicemente opzionale: `null` = «questo server ha
  // guardato e domanda non ce n'è», assente = «server che non sa rispondere
  // alla domanda» (uno vecchio). Il client si comporta diversamente nei due
  // casi — vedi il commento in `emitReviewReadyEdge`.
  question: z.optional(
    z.nullable(
      z.looseObject({
        text: z.string(),
        options: z.array(z.string()),
      }),
    ),
  ),
  // Se l'ULTIMA parola dell'agente sta davvero chiedendo qualcosa a un
  // umano (`commentAsksHuman`, legge le opzioni non la fence). Distinto da
  // `question`, che porta anche le opzioni di una consegna landabile: senza
  // questo campo il titolo del banner e la lista dei tasti dovrebbero
  // condividere lo stesso predicato, e una consegna con la sola opzione
  // "Landa su main" si presenterebbe come una domanda. Opzionale per lo
  // stesso motivo di `question`: assente = server vecchio che non lo sa dire.
  isAsk: z.optional(z.boolean()),
});

// Il gemello di FALLIMENTO del fronte qui sopra: il task è stato PARCHEGGIATO e
// non riparte da solo. Emesso solo sul park terminale (`requeue: false`) — mai
// su un rimessa-in-coda, dove il task si auto-guarisce e un banner sarebbe
// rumore su un ritentativo. `state` distingue le due domande che pone
// all'umano: 'failed' = l'agent non ha prodotto niente, 'blocked' = c'è una
// configurazione da sistemare (worktree, directory del progetto), 'waited_out'
// = la serie di attese dichiarate ha sfondato il tetto, quindi non c'è niente
// di rotto: c'è una condizione che non arriva e la decisione torna all'umano.
// Il terzo valore esiste perché riusare 'blocked' farebbe dire al banner «da
// sistemare» su un task che non ha niente da sistemare.
const taskParkedSchema = z.looseObject({
  type: z.literal('task:parked'),
  projectId: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  state: z.union([z.literal('failed'), z.literal('blocked'), z.literal('waited_out')]),
  reason: z.optional(z.string()),
});

// A card has sat in backlog past UNOWNED_BACKLOG_MS with nobody on it: no
// assignee, no agent topic, no parent, no blocker, and not a person's own
// parking (`createdBy` says who opened it). It is the coordinator's event, not
// a banner: the board does not draw it. The durable trace is the activity_log
// row of the same moment, so a coordinator that was not connected reads it
// there (`GET /api/activity/log?category=board`).
const taskUnownedSchema = z.looseObject({
  type: z.literal('task:unowned'),
  projectId: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  /** `agent:<name>` / `cron:<name>`; `human` cards never raise this. */
  createdBy: z.nullable(z.string()),
  /** Minutes the card has waited since its last touch, rounded down. */
  waitedMinutes: z.number(),
});

// Anteprima LIVE del consumo mentre il turno gira (ogni 4s, mai persistita): la
// card somma `baseMs` + (adesso − turnStartedAt), quindi il tempo mostrato è
// solo ESECUZIONE — le pause tra un turno e l'altro non entrano mai nel conto.
const taskUsageLiveSchema = z.looseObject({
  type: z.literal('task:usage-live'),
  projectId: z.string(),
  taskId: z.string(),
  turnStartedAt: z.number(),
  baseMs: z.number(),
  // The run is open but waits (a question, a permission, a freeze): the time stands still.
  held: z.optional(z.boolean()),
  liveTokens: z.number(),
  model: z.nullable(z.string()),
  // «Sta ancora inquadrando il task»: primo turno, card ancora intatta. Facoltativo
  // perché un client più vecchio del server non lo conosce e un server più vecchio
  // del client non lo manda: assente vale come falso, e nessuna delle due metà si
  // rompe per un chip.
  triage: z.optional(z.boolean()),
  // "The turn ended": the card drops the live chip AT ONCE. It used to drop it
  // on the first `task:updated` whose chip was not `working`, and a dead turn
  // the dispatcher retries sends none, so the stopwatch ran over a session
  // that was not answering. Optional for the same reason as `triage`.
  ended: z.optional(z.boolean()),
  // "What is it doing NOW": the running tool, its input reduced to one line,
  // since when. `null` when no tool is running or the host cannot tell.
  lastTool: z.optional(z.nullable(z.object({
    name: z.string(),
    input: z.nullable(z.string()),
    since: z.number(),
  }))),
  // THE WAIT before a retry: the turn died (usually the provider) and the
  // dispatcher retries at `at`. Transient like the rest of the event, because
  // it is a timer in the process: after a restart it no longer exists.
  retry: z.optional(z.nullable(z.object({
    /** When the retry fires (epoch ms): the card counts down to it. */
    at: z.number(),
    attempt: z.number(),
    cap: z.number(),
    /** The attempt is not counted (provider error, human stop). */
    free: z.boolean(),
    /** Why the turn ended, as `describeTurnEnd` says it. */
    reason: z.string(),
    /** The raw error text, for the tooltip. */
    detail: z.nullable(z.string()),
  }))),
});

// «Questo task sta aspettando una PERSONA», mentre il turno è ancora vivo: un
// pannello di domanda o una richiesta di permesso aperti a metà turno.
//
// Transitorio come `task:usage-live`, e per la stessa ragione più una in più.
// La ragione in più: l'attesa vive nelle mappe in memoria di `ask-user-bridge` e
// `permission-bridge`, quindi a server riavviato NON esiste più. Scriverla in
// `dispatch_state` la farebbe sopravvivere a chi la sostiene — e, provato sul
// campo, farebbe anche uscire il task dalla porta del recupero orfani
// (`ACTIVE_DISPATCH_STATES`), lasciandolo `in_progress` per sempre.
const taskAwaitingHumanSchema = z.looseObject({
  type: z.literal('task:awaiting-human'),
  projectId: z.string(),
  taskId: z.string(),
  /** true quando l'attesa comincia, false quando finisce. */
  waiting: z.boolean(),
  /** Da quale porta arriva. Per chi guarda la board sono lo stesso fatto: serve nei log. */
  source: z.enum(['ask', 'permission']),
});

// L'interruttore auto-dispatch è GLOBALE, non per progetto: ogni header di board
// aperto — non solo quello del progetto toccato — deve girare la pill.
const boardDispatchSchema = z.looseObject({
  type: z.literal('board:dispatch'),
  autoDispatch: z.boolean(),
});

// The model provider is not worth calling until `untilMs`: the plan's usage
// window is spent (server/lib/provider-hold.ts). Nulls lift the hold.
const providerHoldSchema = z.looseObject({
  type: z.literal('provider:hold'),
  untilMs: z.nullable(z.number()),
  window: z.nullable(z.enum(['five_hour', 'seven_day'])),
  reason: z.nullable(z.string()),
  sinceMs: z.nullable(z.number()),
});

// How full the plan's two windows are (server/lib/provider-hold.ts). Not the
// same frame as the hold: the hold says "the wall is here", this says how close
// it is, which is what the status bar shows before anything has stopped.
const providerUsageSchema = z.looseObject({
  type: z.literal('provider:usage'),
  fiveHour: z.nullable(z.object({ utilization: z.number(), resetsAtMs: z.nullable(z.number()) })),
  sevenDay: z.nullable(z.object({ utilization: z.number(), resetsAtMs: z.nullable(z.number()) })),
  observedAtMs: z.number(),
});

// Which agent trees are stopped right now under sustained swap
// (server/services/swap-freeze.ts, broadcast through
// `server/lib/swap-freeze-hold.ts`). Always the WHOLE list, never a delta: a
// client that missed a frame would otherwise keep the frost on a session that
// has been running again for minutes. An empty array is the normal state and
// is what a thaw sends.
const swapFreezeStateSchema = z.looseObject({
  type: z.literal('swap-freeze:state'),
  views: z.array(z.looseObject({
    id: z.string(),
    sessionKey: z.string(),
    topicId: z.nullable(z.string()),
    terminalId: z.nullable(z.string()),
    taskId: z.nullable(z.string()),
    command: z.string(),
    footprintGB: z.number(),
    // Null while the first reading of the episode is still missing: the card
    // shows the freeze anyway, and the numbers arrive on the next frame.
    pagesReadBackPerS: z.nullable(z.number()),
    debtGBPerMin: z.nullable(z.number()),
    frozenAt: z.number(),
    thawBy: z.number(),
    n: z.number(),
  })),
});

const memoryPressureSchema = z.object({
  type: z.literal('memory:pressure'),
  pressure: z.boolean(),
});

// Il cap macchina-wide vive sulla riga riservata '*'. `maxAgentsAuto` è un
// BOOLEANO ("scegli tu in base alla capacità"), non un numero.
const boardGlobalCapSchema = z.looseObject({
  type: z.literal('board:global-cap'),
  maxAgentsAuto: z.boolean(),
  maxAgents: z.number(),
  // The two SPEND caps in USD cents, on the same '*' row and therefore in the
  // same announcement: zero means unlimited, and that is the starting state.
  // Optional: a server older than the counter does not send them, and the panel
  // must read "no cap" instead of failing to update.
  agentCostCapCents: z.optional(z.number()),
  agentCostCapCents24h: z.optional(z.number()),
  agentCostLimit24h: z.optional(z.object({ value: z.number(), unit: z.literal('currency') })),
  // The "by resources" mode and its one knob (the share of this computer Topics
  // may use, 0..1), same row again. Optional for the same reason as the spend
  // caps: a server that predates the mode does not send them, and the panel
  // reads "count mode, default budget" (`capMode` / `budgetShare`) instead of
  // dropping the whole announcement.
  maxAgentsMode: z.optional(z.enum(['count', 'resources'])),
  budgetShare: z.optional(z.number()),
  // How much free memory a new check command needs before it is spawned, in
  // whole GB (`0` = the brake is off). Optional for the same reason again: a
  // server that predates the setting sends nothing, and the panel keeps the
  // default rather than reading the announcement as "switched off".
  checksMemFloorGB: z.optional(z.number()),
  // The global default engine and fallback order, sent only when one was written.
  dispatchModel: z.optional(z.string()),
  dispatchFallbackOrder: z.optional(z.nullable(z.array(z.string()))),
});

const boardSettingsSchema = z.looseObject({
  type: z.literal('board:settings'),
  projectId: z.string(),
  settings: z.looseObject({}),
});

// A decision of the placement triage was made or changed (`shared/triage.ts`).
const triageUpdatedSchema = z.looseObject({
  type: z.literal('triage:updated'),
  projectId: z.string(),
});

// ---- Dev bundle hot-delivery ----------------------------------------------

// Il bundle client è cambiato su disco. `rev` (i nomi ordinati di /assets/*)
// permette al client di NON ricaricarsi se già gira quella revisione.
const uiBundleUpdatedSchema = z.looseObject({
  type: z.literal('ui:bundle-updated'),
  at: z.number(),
  rev: z.optional(z.string()),
});

// Stesso `rev`, ma alla connessione: una finestra che era chiusa al momento del
// deploy converge lo stesso, invece di restare indietro fino al reload manuale.
const uiBundleRevSchema = z.looseObject({
  type: z.literal('ui:bundle-rev'),
  rev: z.string(),
});

// ---- Legacy chat:* events (replaced by topic:* in v3, kept for compat) ----

// I `chat:*` (created/updated/archived/deleted), `provider:current`,
// `provider:changed` e `agent:status` stavano qui: sette schemi che NESSUNO
// mandava e NESSUNO ascoltava — ne' il server li emetteva, ne' il client li
// nominava. Un registro di protocollo che dichiara messaggi inesistenti fa
// credere che una via di sincronizzazione ci sia; il ciclo di vita delle chat
// passa da `topic:*`, che e' vivo. Il test di copertura difende il verso
// opposto (un broadcast senza schema), quindi questi non erano coperti da
// niente. Rimossi il 30/07.

// ---- Git status -----------------------------------------------------------

const gitStatusSchema = z.looseObject({
  type: z.literal('git:status'),
});

// ---- File tree ------------------------------------------------------------

/**
 * Il filesystem del progetto è cambiato. Nessun payload di proposito: chi
 * ascolta ricarica il pezzo che gli serve (vedi `server/file-watcher.ts`).
 */
const filesChangedSchema = z.looseObject({
  type: z.literal('files:changed'),
  projectPath: z.string(),
});

/**
 * The icon of a project changed on disk: it appeared, its bytes changed, or it
 * went away. `version` is the server's identity of the icon now served
 * (`server/lib/project-icon.ts`, `projectIconVersion`), `null` when the folder
 * has none. `path` is the path the clients asked the icon for, so the store can
 * key it without resolving anything. One frame per change, sent only for
 * projects some client has asked about (`server/services/project-icon-watch.ts`).
 */
const projectIconSchema = z.looseObject({
  type: z.literal('project:icon'),
  path: z.string(),
  version: z.nullable(z.string()),
});

/**
 * `project:quota` (limiti-consumo-progetto, USAGE-30, allow-italian: openspec change name): the project's pause,
 * the same state in every chat, the board and the bell at once. `paused:
 * false` is the frame that makes the strip disappear everywhere the instant
 * "Continua" is pressed anywhere, without a reload.
 */
const projectQuotaSchema = z.looseObject({
  type: z.literal('project:quota'),
  projectId: z.string(),
  paused: z.boolean(),
  reason: z.nullable(z.enum(['limit', 'hold-until-tomorrow'])),
  limit: z.nullable(z.number()),
  points24h: z.nullable(z.number()),
});

// ---- Claude session state + events (highest-traffic live path) ------------

/**
 * `session:state` is the hot phase-machine broadcast. We validate the
 * WRAPPER — sessionKey (nullable for terminal sessions) + a state object that
 * must carry claudeSessionId + phase — and accept the rest of the rich
 * ClaudeSessionState via z.looseObject (it evolves across migrations).
 */
const sessionStateSchema = z.looseObject({
  type: z.literal('session:state'),
  sessionKey: z.nullable(z.string()),
  state: z.looseObject({
    claudeSessionId: z.string(),
    phase: z.string(),
  }),
});

// ---- Appaiamento dei dispositivi -------------------------------------------

/**
 * Un dispositivo NUOVO ha chiesto accesso. Va in broadcast perche' la richiesta
 * deve raggiungere la macchina gia' fidata OVUNQUE l'utente stia guardando: se
 * comparisse solo dentro un pannello di impostazioni, chi arriva col telefono in
 * mano resterebbe fermo su una schermata d'attesa senza sapere dove andare — che
 * e' esattamente il vicolo cieco per cui il pairing precedente non e' mai servito
 * a nessuno.
 *
 * `code` viaggia in chiaro e va bene: NON e' un segreto da indovinare, e' una
 * etichetta da CONFRONTARE con quella mostrata sul dispositivo che chiede. Chi
 * riceve questo frame e' gia' dentro.
 */
const authPairRequestedSchema = z.object({
  type: z.literal('auth:pair-requested'),
  requestId: z.string(),
  code: z.string(),
  name: z.string(),
  ip: z.nullable(z.string()),
  /** A Topics server asking to pair as a NODE declares its machine id; a phone or a browser does not. */
  machineId: z.optional(z.nullable(z.string())),
  /** The primary epoch that server declared, when it did. */
  machineEpoch: z.optional(z.nullable(z.number())),
  /** The machine this node's channel currently belongs to, so the card can say who is being replaced. */
  currentPrimaryMachineId: z.optional(z.nullable(z.string())),
});

/** La richiesta e' stata sciolta: serve a togliere il cartello da OGNI finestra
 *  aperta, non solo da quella dove qualcuno ha cliccato. */
const authPairResolvedSchema = z.object({
  type: z.literal('auth:pair-resolved'),
  requestId: z.string(),
  approved: z.boolean(),
  deviceId: z.optional(z.string()),
});

/** Un dispositivo e' stato revocato: le altre finestre aggiornano l'elenco. */
const authDeviceRevokedSchema = z.object({
  type: z.literal('auth:device-revoked'),
  deviceId: z.string(),
});

/**
 * Le concessioni di un dispositivo sono cambiate: qualcosa gli e' stato
 * condiviso, o tolto.
 *
 * NON porta la risorsa, ed e' deliberato: sulla REVOCA la concessione non esiste
 * piu', quindi un filtro per entita' scarterebbe proprio il frame che serve di
 * piu'. Per lo stesso motivo non passa da un broadcast filtrato ma da un invio
 * MIRATO al dispositivo interessato — che e' anche l'unico che ha motivo di
 * riceverlo.
 */
const authSharesChangedSchema = z.object({
  type: z.literal('auth:shares-changed'),
});

/**
 * Whether a session has a turn open, from the server's ledger
 * (`server/lib/turn-ledger.ts`). Sent on every open/close transition, from
 * every source: a turn the route registered, a turn the CLI opened by itself,
 * a session held while a restart decides about it. The turn queue drains on
 * these, not on `stream:end` or on a window's own streaming flag.
 */
const turnStateEntry = {
  sessionKey: z.string(),
  boot: z.string(),
  asOf: z.number(),
  turnId: z.number(),
  open: z.boolean(),
  // On a close: a person stopped the turn / it ended waiting for a person.
  stopped: z.optional(z.literal(true)),
  awaitsHuman: z.optional(z.literal(true)),
  // The latest turn of this boot a person stopped, said on every state after it.
  lastStop: z.optional(z.number()),
};
const turnStateSchema = z.looseObject({ type: z.literal('turn:state'), ...turnStateEntry });
/**
 * Every open turn at the moment a socket opens: a session not listed has none.
 * `awaiting`: sessions whose last turn ended waiting for a person, closed.
 * `stopped`: the other closed sessions with a person's Stop in this boot.
 */
const turnSnapshotSchema = z.looseObject({
  type: z.literal('turn:snapshot'),
  boot: z.string(),
  asOf: z.number(),
  open: z.array(z.looseObject(turnStateEntry)),
  awaiting: z.optional(z.array(z.looseObject(turnStateEntry))),
  stopped: z.optional(z.array(z.looseObject(turnStateEntry))),
});

/** The heat ladder of the server's computer (`shared/machine-heat.ts`). */
const heatJobSchema = z.looseObject({ name: z.string(), project: z.nullable(z.string()), sessionKey: z.nullable(z.string()) });
const heatStateSchema = z.looseObject({ type: z.literal('heat:state'), level: z.number(), since: z.nullable(z.number()), cause: z.nullable(heatJobSchema), causeSince: z.nullish(z.number()), heaviest: z.nullish(z.looseObject({ kind: z.string(), name: z.string() })), waiting: z.optional(z.number()), resumeAt: z.nullable(z.number()), paused: z.array(heatJobSchema), stuckSince: z.nullable(z.number()), machine: z.string() });
/** A chat entered or left the line of the machine's turn ceiling: its own turn waits for room. */
const turnQueuedSchema = z.looseObject({ type: z.literal('turn:queued'), sessionKey: z.string(), queued: z.boolean(), machine: z.optional(z.string()) });

/**
 * A session's named background work changed (a task listed or gone, a Monitor
 * recognised): windows refetch `GET /api/topics/streaming` now rather than at
 * the next 15 s poll. It carries no list: the route stays the one source.
 */
const backgroundChangedSchema = z.looseObject({
  type: z.literal('background:changed'),
  topicId: z.string(),
  sessionKey: z.string(),
});

/**
 * A run of a command from the chat (Run under a code block) started or ended
 * (CMDRUN-05): the windows showing that reply read its runs again. Owner-only:
 * not in `GUEST_SAFE_FRAMES` (`server/lib/grants.ts`).
 */
const commandRunUpdatedSchema = z.looseObject({
  type: z.literal('command-run:updated'),
  sessionKey: z.string(),
  messageId: z.string(),
  runId: z.string(),
  status: z.enum(['running', 'done', 'error', 'stopped', 'unknown']),
});

// ---- Registry --------------------------------------------------------------

const OUTBOUND_SCHEMAS = {
  // Connection lifecycle
  'connected': connectedSchema,
  'pong': pongSchema,
  'server:restarting': serverRestartingSchema,
  // Notification
  'dashboard:updated': dashboardUpdatedSchema,
  // Turn ledger
  'turn:state': turnStateSchema,
  'turn:snapshot': turnSnapshotSchema,
  'turn:queued': turnQueuedSchema,
  'heat:state': heatStateSchema,
  // Stream
  'stream:end': streamEndSchema,
  'stream:action': streamActionSchema,
  'stream:catchup': streamCatchupSchema,
  // Collaboration
  'typing': typingBroadcastSchema,
  'drag:start': dragStartBroadcastSchema,
  'drag:end': dragEndBroadcastSchema,
  'drag:accepted': dragAcceptedBroadcastSchema,
  'presence:windows': presenceWindowsBroadcastSchema,
  // Topic lifecycle
  'topic:switch': topicSwitchSchema,
  'topic:created': topicCreatedSchema,
  'topic:updated': topicUpdatedSchema,
  'background:changed': backgroundChangedSchema,
  'topic:archived': topicArchivedSchema,
  'topic:deleted': topicDeletedSchema,
  'topic:switch:complete': topicSwitchCompleteSchema,
  // Task / board
  // Worktree
  'worktree:new': worktreeNewSchema,
  'worktree:updated': worktreeUpdatedSchema,
  'worktree:deleted': worktreeDeletedSchema,
  // UI state
  'ui-state:updated': uiStateUpdatedSchema,
  'ui-state:patch': uiStatePatchSchema,
  // Project — the live events the server actually emits (projects.ts).
  'project:new': projectNewSchema,
  'project:archived': projectArchivedSchema,
  'project:updated': projectUpdatedSchema,
  'project:deleted': projectDeletedSchema,
  'sidebar-folders:updated': sidebarFoldersUpdatedSchema,
  // Provider
  'providers:snapshot': providersSnapshotSchema,
  // Errors
  'error': errorMessageSchema,
  // Handshake echo (welcome is sent right after connected)
  'welcome': welcomeMessageSchema,
  // Approvals
  // Stream cluster (provider streaming)
  'stream:start': streamStartSchema,
  'stream:content_chunk': streamContentChunkSchema,
  'stream:context': streamContextSchema,
  'stream:usage': streamUsageSchema,
  'stream:thinking_start': streamThinkingStartSchema,
  'stream:thinking_end': streamThinkingEndSchema,
  'stream:thinking_chunk': streamThinkingChunkSchema,
  'stream:error': streamErrorSchema,
  'stream:slow': streamSlowSchema,
  'stream:resumed': streamResumedSchema,
  'stream:alive': streamAliveSchema,
  'stream:retry': streamRetrySchema,
  'stream:compaction': streamCompactionSchema,
  'stream:command-answer': streamCommandAnswerSchema,
  'stream:tool_call': streamToolCallSchema,
  'stream:tool_detail': streamToolDetailSchema,
  'stream:tool_result': streamToolResultSchema,
  'stream:tool_update': streamToolUpdateSchema,
  'stream:tool_usage': streamToolUsageSchema,
  'stream:tool_user_input_required': streamToolUserInputRequiredSchema,
  'stream:tool_permission_required': streamToolPermissionRequiredSchema,
  'stream:tool_permission_resolved': streamToolPermissionResolvedSchema,
  // Message cluster
  'message': messageLegacySchema,
  'message:new': messageNewSchema,
  'message:media': messageMediaSchema,
  'message:unheld': messageUnheldSchema,
  // Misc domain
  'browser:navigate': browserNavigateSchema,
  'browser:force-open': browserForceOpenSchema,
  'browser:file-sheet': browserFileSheetSchema,
  'browser:close-pane': browserClosePaneSchema,
  'browser:focus-pane': browserFocusPaneSchema,
  'browser:login-request': browserLoginRequestSchema,
  'browser:login-done': browserLoginDoneSchema,
  'browser:open-near-pane': browserOpenNearPaneSchema,
  'browser:open-task-tab': browserOpenTaskTabSchema,
  'pane:focus-suggest': paneFocusSuggestSchema,
  'clear': clearSchema,
  'cron:updated': cronUpdatedSchema,
  'hub:live': hubLiveSchema,
  'channels:changed': channelsChangedSchema,
  'gateway:status': gatewayStatusSchema,
  'machine:updated': machineUpdatedSchema,
  'primary:hold': primaryHoldSchema,
  'person-key:changed': personKeyChangedSchema,
  'person-key:enroll-requested': personKeyEnrollRequestedSchema,
  'machine:upserted': machineUpsertedSchema,
  'machine:deleted': machineDeletedSchema,
  'memory:updated': memoryUpdatedSchema,
  'goal:updated': goalUpdatedSchema,
  'open-questions:updated': openQuestionsUpdatedSchema,
  'plan:forecast': planForecastSchema,
  'plan:comment': planCommentSchema,
  'close-state:updated': closeStateUpdatedSchema,
  'open-project': openProjectSchema,
  'open-tab': openTabSchema,
  'topics:reordered': topicsReorderedSchema,
  'ui-state:init': uiStateInitSchema,
  'scripts:output': scriptsOutputSchema,
  'scripts:updated': scriptsUpdatedSchema,
  'command-run:updated': commandRunUpdatedSchema,
  'terminal:sessions': terminalSessionsSchema,
  'terminal:activity': terminalActivitySchema,
  // Board / task
  'task:created': taskCreatedSchema,
  'task:updated': taskUpdatedSchema,
  'task:deleted': taskDeletedSchema,
  'mail-wait:changed': mailWaitChangedSchema,
  'local-wait:changed': localWaitChangedSchema,
  'task:review-ready': taskReviewReadySchema,
  'task:parked': taskParkedSchema,
  'task:unowned': taskUnownedSchema,
  'task:usage-live': taskUsageLiveSchema,
  'task:awaiting-human': taskAwaitingHumanSchema,
  'board:dispatch': boardDispatchSchema,
  'board:global-cap': boardGlobalCapSchema,
  'provider:hold': providerHoldSchema,
  'provider:usage': providerUsageSchema,
  'board:settings': boardSettingsSchema,
  'triage:updated': triageUpdatedSchema,
  // The swap freeze: which trees are stopped right now, as a whole list.
  'swap-freeze:state': swapFreezeStateSchema,
  'memory:pressure': memoryPressureSchema,
  // Dev bundle hot-delivery
  'ui:bundle-updated': uiBundleUpdatedSchema,
  'ui:bundle-rev': uiBundleRevSchema,
  // Legacy chat:* (replaced by topic:* in v3, kept for backward compat)
  // Provider niche
  // Git status — the live event git-watcher actually emits.
  'git:status': gitStatusSchema,
  // Filesystem del progetto — l'evento che il file-watcher emette.
  'files:changed': filesChangedSchema,
  'project:icon': projectIconSchema,
  'project:quota': projectQuotaSchema,
  // Claude session state (highest-traffic live path)
  'session:state': sessionStateSchema,
  // Appaiamento dei dispositivi
  'auth:pair-requested': authPairRequestedSchema,
  'auth:pair-resolved': authPairResolvedSchema,
  'auth:device-revoked': authDeviceRevokedSchema,
  'auth:shares-changed': authSharesChangedSchema,
  // Cronologia delle notifiche
  // Lo stato di attenzione (notifications-redesign)
  'notice:test': noticeTestSchema,
  'attention:init': attentionInitSchema,
  'attention:updated': attentionUpdatedSchema,
  'attention:history': attentionHistorySchema,
} as const;

/**
 * I tipi che il server può mandare — DERIVATI dal registro, non riscritti a
 * mano: aggiungere uno schema aggiunge il tipo, e non c'è modo di scordarsi
 * l'uno o l'altro.
 */
export type OutboundType = keyof typeof OUTBOUND_SCHEMAS;

export type OutboundFrameClass = 'global' | 'topic' | 'project' | 'board';

/** Every registered frame has an explicit routing class. */
export const OUTBOUND_FRAME_CLASSES: Record<OutboundType, OutboundFrameClass> = {
  'attention:history': 'global',
  'attention:init': 'global',
  'attention:updated': 'global',
  'auth:device-revoked': 'global',
  'auth:pair-requested': 'global',
  'auth:pair-resolved': 'global',
  'auth:shares-changed': 'global',
  'background:changed': 'global',
  'board:dispatch': 'board',
  'board:global-cap': 'board',
  'board:settings': 'board',
  'triage:updated': 'board',
  'browser:close-pane': 'global',
  'browser:focus-pane': 'global',
  'browser:force-open': 'global',
  'browser:file-sheet': 'global',
  'browser:login-done': 'global',
  'browser:login-request': 'global',
  'browser:navigate': 'global',
  'browser:open-near-pane': 'global',
  'browser:open-task-tab': 'global',
  'clear': 'global',
  'command-run:updated': 'topic',
  'connected': 'global',
  'cron:updated': 'global',
  'hub:live': 'global',
  'channels:changed': 'global',
  'dashboard:updated': 'global',
  'drag:accepted': 'topic',
  'drag:end': 'topic',
  'drag:start': 'topic',
  'error': 'global',
  'files:changed': 'project',
  'gateway:status': 'global',
  'git:status': 'project',
  'goal:updated': 'global',
  'open-questions:updated': 'global',
  'plan:forecast': 'board',
  'plan:comment': 'board',
  'close-state:updated': 'global',
  'machine:deleted': 'global',
  'machine:updated': 'global',
  'primary:hold': 'global',
  'person-key:changed': 'global',
  'person-key:enroll-requested': 'global',
  'machine:upserted': 'global',
  'memory:updated': 'global',
  'message': 'topic',
  'message:media': 'topic',
  'message:new': 'global',
  'message:unheld': 'global',
  'notice:test': 'global',
  'open-project': 'global',
  'open-tab': 'global',
  'pane:focus-suggest': 'global',
  'pong': 'global',
  'server:restarting': 'global',
  'presence:windows': 'global',
  'project:archived': 'project',
  'project:deleted': 'project',
  'sidebar-folders:updated': 'global',
  'project:icon': 'project',
  'project:quota': 'project',
  'project:new': 'project',
  'project:updated': 'project',
  'provider:hold': 'global',
  'provider:usage': 'global',
  'providers:snapshot': 'global',
  'scripts:output': 'global',
  'scripts:updated': 'global',
  'session:state': 'global',
  'stream:action': 'global',
  'stream:alive': 'topic',
  'stream:catchup': 'topic',
  'stream:command-answer': 'topic',
  'stream:compaction': 'topic',
  'stream:content_chunk': 'topic',
  'stream:context': 'topic',
  'stream:end': 'global',
  'stream:error': 'topic',
  'stream:resumed': 'topic',
  'stream:retry': 'topic',
  'stream:slow': 'topic',
  'stream:start': 'global',
  'stream:thinking_chunk': 'topic',
  'stream:thinking_end': 'topic',
  'stream:thinking_start': 'topic',
  'stream:tool_call': 'topic',
  'stream:tool_detail': 'topic',
  'stream:tool_permission_required': 'topic',
  'stream:tool_permission_resolved': 'topic',
  'stream:tool_result': 'topic',
  'stream:tool_update': 'topic',
  'stream:tool_usage': 'topic',
  'stream:tool_user_input_required': 'topic',
  'stream:usage': 'topic',
  'swap-freeze:state': 'board',
  'memory:pressure': 'board',
  'task:awaiting-human': 'board',
  'task:created': 'board',
  'task:deleted': 'board',
  'mail-wait:changed': 'board',
  'local-wait:changed': 'board',
  'task:parked': 'board',
  'task:unowned': 'board',
  'task:review-ready': 'board',
  'task:updated': 'board',
  'task:usage-live': 'board',
  'terminal:activity': 'global',
  'terminal:sessions': 'global',
  'topic:archived': 'global',
  'topic:deleted': 'global',
  'topic:created': 'global',
  'topic:switch': 'global',
  'topic:switch:complete': 'global',
  'topic:updated': 'global',
  'topics:reordered': 'global',
  'turn:queued': 'global',
  'heat:state': 'global',
  'turn:snapshot': 'global',
  'turn:state': 'global',
  'typing': 'topic',
  'ui-state:init': 'global',
  'ui-state:patch': 'global',
  'ui-state:updated': 'global',
  'ui:bundle-rev': 'global',
  'ui:bundle-updated': 'global',
  'welcome': 'global',
  'worktree:deleted': 'project',
  'worktree:new': 'project',
  'worktree:updated': 'project',
};

/**
 * La forma minima di un messaggio in uscita: il `type` deve stare nel registro,
 * il resto del payload lo controlla lo schema a runtime (`validateOutbound`, in
 * dev) e i fixture in `tests/unit/ws-outbound-schema.test.ts`.
 *
 * PERCHÉ solo il `type` e non l'intero payload inferito da Zod: gli schemi sono
 * `z.looseObject`, quindi inferiscono un index signature `[k: string]: unknown`
 * — e un'INTERFACCIA TypeScript (`Task`, `Topic`, `Machine`…) non è assegnabile
 * a un tipo con index signature, perché le interfacce non ne ricevono uno
 * implicito. Pretendere il payload completo qui vorrebbe dire riscrivere ogni
 * call site per accontentare una regola di assegnabilità, non per correggere un
 * bug. Il vincolo sul `type` invece paga subito: un broadcast con un tipo NUOVO
 * (o costruito da una `string` qualsiasi) non compila finché non ha uno schema.
 * @knipignore read as source by native/server-hub tests
 */
export interface OutboundMessage {
  type: OutboundType;
  [key: string]: unknown;
}

export type ValidationResult =
  | { ok: true }
  /** `type` c'è quando il frame ne aveva uno leggibile — serve al log lato client
   *  per dire QUALE messaggio è stato scartato, non solo che qualcosa è caduto. */
  | { ok: false; error: string; type?: string };

/**
 * Validate an outbound message at emit time. Returns ok:true for types
 * not in the registry (passthrough — incremental migration), ok:true for
 * registered types that pass their schema, ok:false with the path-qualified
 * Zod error when a registered type fails to parse.
 */
export function validateOutbound(msg: unknown): ValidationResult {
  if (typeof msg !== 'object' || msg === null) {
    return { ok: false, error: '<root>: expected object' };
  }
  const type = (msg as { type?: unknown }).type;
  if (typeof type !== 'string') {
    return { ok: false, error: 'type: missing or not a string' };
  }
  const schema = (OUTBOUND_SCHEMAS as Record<string, z.ZodMiniType>)[type];
  if (!schema) {
    // Unmodeled type — passthrough is OK. Future commits add more schemas.
    return { ok: true };
  }
  const result = schema.safeParse(msg);
  if (result.success) return { ok: true };
  return { ok: false, type, error: formatZodIssues(result.error) };
}
