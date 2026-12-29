// Pure merge logic for `stream:catchup` events.
//
// The server emits `stream:catchup` on every fresh WS connect (initial app
// load, browser refresh, network reconnect, second window). It carries the
// in-memory accumulated text + thinking AND the persisted toolCalls + blocks
// from the partial DB row, so a late joiner sees the full mid-stream state
// instead of an empty bubble that suddenly fills in via subsequent
// stream:content_chunk deltas.
//
// This module isolates the merge from React state hooks so the invariants
// can be unit-tested without rendering the chat. The actual integration
// path lives in `useChat.ts` (case 'stream:catchup').
//
// Merge invariants
// ────────────────
// 1. When a partial assistant message already exists locally (e.g. a tool
//    call that arrived via WS before catchup, or a previous catchup), we
//    UPDATE it in place — never replace it. Replacing would discard local
//    progress that the server hasn't observed yet.
//
// 2. Server-truth fields (toolCalls/blocks from DB) take precedence ONLY
//    when present in the catchup event. `undefined` means "server did not
//    send this — keep whatever the local partial already had". This is
//    what makes a tool_call event arriving before catchup safe: catchup
//    doesn't wipe it.
//
// 3. Content/thinking: catchup carries the cumulative text from the
//    in-memory stream buffer. We prefer the catchup value when non-empty,
//    but fall back to the existing partial to avoid clobbering local
//    state with a "" (e.g. when the stream just started and the buffer
//    hasn't received its first delta yet).

import type { ChatMessage, ContentBlock, ToolCall } from '../types';
import { isActiveTool } from '../components/Chat/toolGrouping';
import { splitHeldLine } from '../../../shared/held-command';

/**
 * Il prefisso degli id CONIATI DAL CLIENT.
 *
 * Il server usa `crypto.randomUUID()` (`createPartialMessage`, server/utils.ts),
 * quindi un id che comincia così non è mai stato in DB: è un segnaposto che
 * questa finestra si è disegnata da sola in attesa di sapere il nome vero della
 * riga. Serve saperlo distinguere perché quel segnaposto DEVE farsi da parte
 * quando l'id durevole arriva: due nomi per lo stesso turno significano due
 * bolle non appena la storia si ricarica.
 */
export const CLIENT_MESSAGE_ID_PREFIX = 'msg_';

export function isClientGeneratedMessageId(id: string | undefined): boolean {
  return !!id && id.startsWith(CLIENT_MESSAGE_ID_PREFIX);
}

/**
 * Un `message:new` che arriva mentre un turno è in volo: È la sua fine, o è
 * un'altra riga?
 *
 * IL DIFETTO CHE CHIUDE. La risposta si dava per POSIZIONE: «l'ultimo messaggio
 * è un assistant parziale, quindi questa riga persistita è lui». Ma a turno
 * aperto il server scrive e trasmette anche righe che con quel turno non
 * c'entrano — l'uscita di un sotto-agente, che `server/lib/subagent-watch.ts`
 * consegna come un `message:new` qualunque. Quella riga si prendeva id, testo e
 * bandiera della bolla viva; il turno continuava a scrivere DENTRO il rapporto
 * del sotto-agente, e il resto della risposta usciva incollato sotto di lui.
 *
 * La risposta giusta è per IDENTITÀ: `stream:start` annuncia l'id della riga che
 * il turno sta scrivendo, il segnaposto lo porta, e la riga che chiude il turno
 * ha quello stesso id. Tutto il resto si accoda.
 *
 * `streamingMessageId` è la seconda rete, indipendente dalla prima: copre il
 * segnaposto rimasto senza nome (un server che non annuncia `messageId`), dove
 * l'unica cosa che sappiamo è che l'id in volo NON è quello che sta arrivando.
 */
export function shouldAdoptIntoPlaceholder(args: {
  incomingId: string | undefined;
  incomingRole: ChatMessage['role'];
  last: ChatMessage | undefined;
  streamingMessageId: string | undefined;
}): boolean {
  const { incomingId, incomingRole, last, streamingMessageId } = args;
  // Senza id è una aggiunta sintetica (i marcatori `agents:spawned`): non deve
  // poter toccare un segnaposto in volo.
  if (!incomingId) return false;
  if (incomingRole !== 'assistant') return false;
  if (last?.role !== 'assistant' || !last.partial) return false;
  if (!isClientGeneratedMessageId(last.id)) return incomingId === last.id;
  if (streamingMessageId && streamingMessageId !== incomingId) return false;
  return true;
}

export interface CatchupPayload {
  messageId?: string;
  content?: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  blocks?: ContentBlock[];
  /**
   * The server is replaying this turn after a restart and sends what it has
   * re-emitted so far; the chunks that follow start from there. Anything the
   * bubble holds beyond it would be written twice.
   */
  reattached?: boolean;
}

const hasLiveOutput = (tc: ToolCall | undefined): boolean =>
  !!tc && isActiveTool(tc) && typeof tc.result === 'string' && splitHeldLine(tc.result).output !== '';

/**
 * A call still running keeps the live output this window already shows when
 * the catch-up brings none for it (CHAT-TOOL-11).
 *
 * The server puts each running call's last tail in the catch-up
 * (`server/lib/live-tool-tail.ts`), but a frame built before the first tail,
 * or by a server older than that, carries the call without output. The blocks
 * of the catch-up REPLACE the local ones, so that call wiped the lines on
 * screen until the command printed again, and for good if it never did. A
 * catch-up that does carry a tail wins: it is the newer one.
 */
function keepLiveOutput<T>(
  items: readonly T[] | undefined,
  local: ReadonlyMap<string, ToolCall>,
  pick: (item: T) => ToolCall | undefined,
  put: (item: T, tc: ToolCall) => T,
): T[] | undefined {
  if (!items || local.size === 0) return items as T[] | undefined;
  let changed = false;
  const out = items.map((item) => {
    const tc = pick(item);
    if (!tc || !isActiveTool(tc) || hasLiveOutput(tc)) return item;
    const mine = local.get(tc.id);
    if (!mine || !hasLiveOutput(mine)) return item;
    changed = true;
    return put(item, { ...tc, result: mine.result });
  });
  return changed ? out : (items as T[]);
}

/** The running calls of the local partial that show live output, by id. */
function liveOutputById(message: ChatMessage): Map<string, ToolCall> {
  const out = new Map<string, ToolCall>();
  for (const tc of message.toolCalls ?? []) if (hasLiveOutput(tc)) out.set(tc.id, tc);
  for (const b of message.blocks ?? []) if (b.kind === 'tool' && hasLiveOutput(b.toolCall)) out.set(b.toolCall.id, b.toolCall);
  return out;
}

/**
 * `incoming`, a copy of the turn in flight read from the server, with the live
 * output `local` shows for each call still running that `incoming` brings
 * without any (CHAT-TOOL-11). The same reference when there is nothing to keep.
 *
 * The history page a reopening window reads lands AFTER its catch-up and its
 * copy of the row replaces the bubble, so a page without the tail (a server
 * older than the one that puts it there) wiped the lines the catch-up had just
 * restored, for good if the command printed nothing more.
 */
export function withLocalLiveOutput(incoming: ChatMessage, local: ChatMessage | undefined): ChatMessage {
  if (!local) return incoming;
  const live = liveOutputById(local);
  if (live.size === 0) return incoming;
  const toolCalls = keepLiveOutput(incoming.toolCalls, live, (tc) => tc, (_tc, next) => next);
  const blocks = keepLiveOutput(
    incoming.blocks,
    live,
    (b) => (b.kind === 'tool' ? b.toolCall : undefined),
    (b, next) => ({ ...b, toolCall: next }) as ContentBlock,
  );
  if (toolCalls === incoming.toolCalls && blocks === incoming.blocks) return incoming;
  return { ...incoming, toolCalls, blocks };
}

/**
 * Compute the next assistant message for a session given the incoming
 * catchup payload and the current last message (may be undefined).
 *
 * Returns the new/updated assistant message that should replace or be
 * appended to the session's message list. The caller is responsible for
 * splicing it into state.
 */
export function mergeCatchupIntoPartial(
  payload: CatchupPayload,
  lastMessage: ChatMessage | undefined,
  generateId: () => string,
  nowIso: string,
): ChatMessage {
  if (lastMessage?.role === 'assistant' && lastMessage.partial) {
    // Merging INTO the local partial: prefer server-truth tool/block lists when
    // the catchup carries them; otherwise keep the partial's own so a tool_call
    // event that arrived between WS open and catchup delivery isn't lost.
    const live = liveOutputById(lastMessage);
    const toolCalls = keepLiveOutput(payload.toolCalls, live, (tc) => tc, (_tc, next) => next);
    const blocks = keepLiveOutput(
      payload.blocks,
      live,
      (b) => (b.kind === 'tool' ? b.toolCall : undefined),
      (b, next) => ({ ...b, toolCall: next }) as ContentBlock,
    );
    const kept: ChatMessage = payload.reattached
      ? { ...lastMessage, content: '', thinking: undefined, toolCalls: undefined, blocks: undefined }
      : lastMessage;
    return {
      ...kept,
      // L'id durevole si ADOTTA, ma solo sopra un segnaposto coniato qui. Un id
      // che viene dal DB non si tocca mai (ci sono già dei marker ancorati, e il
      // server non cambia idea sul nome di una riga a metà turno); un `msg_…`
      // invece è provvisorio per costruzione, e tenerlo vuol dire che il
      // prossimo `loadHistory` non riconoscerà la bolla che ha davanti.
      ...(payload.messageId && isClientGeneratedMessageId(lastMessage.id)
        ? { id: payload.messageId }
        : {}),
      content: payload.content || kept.content || '',
      thinking: payload.thinking || kept.thinking,
      toolCalls: toolCalls ?? kept.toolCalls,
      blocks: blocks ?? kept.blocks,
    };
  }

  // Creating a NEW assistant message: do NOT fall back to lastMessage's
  // tool/block lists. Here lastMessage is a *different*, already-finalized
  // message (e.g. the previous turn), so inheriting its toolCalls would render
  // that turn's stale tool-call card on this fresh bubble.
  return {
    id: payload.messageId || generateId(),
    role: 'assistant',
    content: payload.content || '',
    thinking: payload.thinking || undefined,
    toolCalls: payload.toolCalls,
    blocks: payload.blocks,
    timestamp: nowIso,
    partial: true,
  };
}

/**
 * Applies a catch-up to a session's message list.
 *
 * The last row is not always still `partial` (the turn may have been
 * finalized locally before a reconnect replays the catch-up). Appending then
 * produced a second row with the same id, up to four of them over several
 * reconnects. A row that already carries the catch-up id is replaced in place.
 */
export function applyCatchupToMessages(
  messages: ChatMessage[],
  payload: CatchupPayload,
  generateId: () => string,
  nowIso: string,
): ChatMessage[] {
  const lastIndex = messages.length - 1;
  const last = messages[lastIndex];
  if (last?.role === 'assistant' && last.partial) {
    const updated = [...messages];
    updated[lastIndex] = mergeCatchupIntoPartial(payload, last, generateId, nowIso);
    return updated;
  }
  const sameId = payload.messageId
    ? messages.findIndex((m) => m.role === 'assistant' && m.id === payload.messageId)
    : -1;
  if (sameId >= 0) {
    const updated = [...messages];
    updated[sameId] = mergeCatchupIntoPartial(payload, { ...messages[sameId], partial: true }, generateId, nowIso);
    return updated;
  }
  return [...messages, mergeCatchupIntoPartial(payload, last, generateId, nowIso)];
}
