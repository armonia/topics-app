import { useCallback } from 'react';
import type { ChatMessage, CompactionMarker, ToolCall, WSFrameRow, WSMessage } from '../types';
// "Un turno che non ha prodotto niente non lascia niente" — la STESSA regola che
// applica il server prima di cancellare la riga. Due definizioni di "vuoto"
// vorrebbero dire bolla via da una parte e ancora lì dall'altra.
import { liveInterruptionBlock } from '../components/Chat/turnError';
import { COMMAND_ANSWER_EVENT } from '../lib/commandAnswer';
import {
getQueue as getTurnQueue,
removeTurn,
storedQueueSessions
} from '../state/chatQueue';
import {
// Importata con l'alias storico: e' una funzione di MODULO, quindi stabile per
// definizione — ed e' anche il motivo per cui non compare in nessuna lista di
// dipendenze, mentre il vecchio `setMessages` di `useState` ci compariva.
updateMessages as setMessages
} from '../state/messageStore';
import { noteServerTurn, noteStopHeard, noteTurnSnapshot } from '../state/serverTurn';
import {
finishStreamTokenRate
} from '../state/streamTokenRate';
import { cacheMessages } from './chatMessageCache';
import { cleanInvisibleMarkers, generateMessageId, setStreaming, setThinking } from './chatShared';
import { HeldToolFacts, patchToolCallOrHold, withPermissionAsked, withPermissionResolved, withQuestionAsked } from './heldToolFacts';
import { LiveTurnIds, carryLateStart, liveAssistantIndex, type LateDelta } from './liveTurn';
import { adoptDurableMessageId } from './ownBubble';
import { senderAlsoSeesFrame } from './senderAlsoSees';
import { rememberReasoningTranslation } from '../state/reasoningTranslations';
import { applyCatchupToMessages } from './streamCatchupMerge';
import { clearPartialForReattach, reviveClosedBubble } from './streamReattachReset';
import { TextPaintGate } from './textPaintGate';
import { toolUpdatePatch, withToolUpdate, type ToolUpdateEvent } from './toolUpdatePatch';
import { useRefMirror } from './useRefMirror';









export interface StreamEventsCtx {
  heldBehindEndRef: React.RefObject<Map<string, WSMessage[]>>;
  flushLiveDeltas: (sessionKey?: string) => void;
  flushToolUpdates: (sessionKey?: string) => void;
  localSSESessionsRef: React.RefObject<Set<string>>;
  ownReplyClosedRef: React.RefObject<Set<string>>;
  swallowedAfterReplyRef: React.RefObject<Set<string>>;
  endedDuringOwnSseRef: React.RefObject<Set<string>>;
  scheduleSSEFailsafe: (sessionKey: string) => void;
  textPaintGateRef: React.RefObject<TextPaintGate>;
  beginStreaming: (sessionKey: string) => void;
  resetStreamTimeout: (sessionKey: string) => void;
  streamMessageIdRef: React.RefObject<LiveTurnIds>;
  liveDeltaBufferRef: React.RefObject<Map<string, { content: string; thinking: string; }>>;
  reserveThinkingRow: (sessionKey: string) => void;
  bufferLiveDelta: (sessionKey: string, contentDelta?: string, thinkingDelta?: string, late?: LateDelta["frame"]) => void;
  pendingLateStartRef: React.RefObject<Set<string>>;
  relightSettledTurn: (sessionKey: string, messageId?: string) => void;
  upsertMarker: (sessionKey: string, marker: CompactionMarker) => void;
  addToolCallToLastMessage: (sessionKey: string, toolCall: ToolCall, frame?: WSFrameRow) => void;
  applyToolPatch: (sessionKey: string, toolCallId: string, patch: (tc: ToolCall) => ToolCall) => void;
  bufferToolUpdate: (sessionKey: string, toolCallId: string, partialResult: string) => void;
  heldToolFactsRef: React.RefObject<HeldToolFacts>;
  updateLastMessage: (sessionKey: string, updates: Partial<ChatMessage>) => void;
  clearStreamTimeout: (sessionKey: string) => void;
  turnEndsRef: React.RefObject<Map<string, number>>;
  dropEmptyTurn: (sessionKey: string, messageId?: string) => boolean;
  discardedRowsRef: React.RefObject<Map<string, Set<string>>>;
  settleTurn: (sessionKey: string) => void;
  wsHandlersRef: React.RefObject<Set<(event: WSMessage) => void>>;
  setGatewayConnected: (value: React.SetStateAction<boolean>) => void;
  drainTurnQueueRef: React.RefObject<((sk: string, attempt?: number) => void) | null>;
}

export function useStreamEvents(ctx: StreamEventsCtx) {
  const { heldBehindEndRef, flushLiveDeltas, flushToolUpdates, localSSESessionsRef, ownReplyClosedRef, swallowedAfterReplyRef, endedDuringOwnSseRef, scheduleSSEFailsafe, textPaintGateRef, beginStreaming, resetStreamTimeout, streamMessageIdRef, liveDeltaBufferRef, reserveThinkingRow, bufferLiveDelta, pendingLateStartRef, relightSettledTurn, upsertMarker, addToolCallToLastMessage, applyToolPatch, bufferToolUpdate, heldToolFactsRef, updateLastMessage, clearStreamTimeout, turnEndsRef, dropEmptyTurn, discardedRowsRef, settleTurn, wsHandlersRef, setGatewayConnected, drainTurnQueueRef } = ctx;


  const handleStreamEvent = useCallback((event: WSMessage) => {
    // Every stream:* and message:media variant carries a sessionKey, but the
    // dispatcher upstream accepts the full WSMessage union (which includes
    // events that don't). Narrow via `in` so the rest of this function can
    // use `sessionKey` without per-case re-narrowing on each switch arm.
    const sessionKey = 'sessionKey' in event ? (event as { sessionKey?: string }).sessionKey : undefined;
    if (!sessionKey) return;
    // A translated reasoning sentence only fills the translation store: it
    // touches no message, so it neither waits behind an end nor flushes the
    // buffered text, and it is safe to receive twice.
    if (event.type === 'stream:reasoning_translation') {
      rememberReasoningTranslation(event.source, event.text);
      return;
    }
    // An end is waiting for its last words to be painted: what follows it waits too.
    const heldBehindEnd = heldBehindEndRef.current.get(sessionKey);
    if (heldBehindEnd) { heldBehindEnd.push(event); return; }

    // Ordering guarantee: a non-delta event must see buffered text already
    // committed before it reads/mutates the last message (blocks timeline).
    if (event.type !== 'stream:content_chunk' && event.type !== 'stream:thinking_chunk') {
      flushLiveDeltas(sessionKey);
    }
    // Stessa regola per gli output di tool bufferati: qualunque evento che NON
    // sia un altro `tool_update` deve vedere l'ultimo parziale già applicato. Il
    // caso che conta è `stream:tool_result`, che scrive l'esito definitivo sulla
    // stessa riga: se un parziale in coda atterrasse dopo, lo sovrascriverebbe
    // con del testo vecchio.
    if (event.type !== 'stream:tool_update') {
      flushToolUpdates(sessionKey);
    }

    // Skip WS stream events for sessions with an active local SSE stream
    // (sendMessage already processes these via HTTP response — avoid double content).
    //
    // `stream:usage` NON è fra i saltati, ed è il motivo per cui la finestra da
    // cui parte il turno vedeva i token fermi a zero.
    //
    // Questo cancello esiste contro il DOPPIONE: ciò che l'SSE della nostra
    // POST /api/chat già porta non va riprocessato dal filo. Il consumo però
    // sull'SSE non viaggia — il server lo emette SOLO come broadcast WS
    // (routes/chat.ts, `onUsage`) — e da quando i numeri vivono sulla riga del
    // messaggio invece che in uno stato dentro la striscia (676b9e28, «I numeri
    // del turno vivono sul messaggio»), passano di qui: prima
    // `TurnActivityIndicator` si iscriveva al filo per conto suo e questo
    // cancello non lo toccava. Risultato: la finestra che stai guardando —
    // quella che ha mandato il messaggio — era l'UNICA a non vedere crescere il
    // consumo, mentre le altre sì.
    //
    // Farlo passare non può duplicare niente: il server manda TOTALI già
    // accumulati e il gestore li SCRIVE (non li somma) sull'ultima riga, quindi
    // riceverlo due volte darebbe lo stesso numero. Gli eventi TERMINALI
    // restano scartati — processarli qui duplicherebbe la finalizzazione — ma
    // non li buttiamo del tutto: dicono che il server ha chiuso il turno, e se
    // il nostro SSE non chiude dietro sono l'unico modo per accorgersene. Vedi
    // scheduleSSEFailsafe.
    // `stream:tool_permission_required` passa per la STESSA ragione di
    // `stream:usage`, ed è il caso peggiore della stessa famiglia: il pannello
    // del permesso viaggia SOLO su WebSocket (`server/routes/topics.ts:2057`) e
    // sull'SSE non c'è. Scartandolo, la finestra che possiede l'SSE — cioè
    // proprio quella da cui hai mandato il messaggio — era strutturalmente
    // CIECA al pannello che stava aspettando: restava a girare, mentre il
    // telefono, che l'SSE non ce l'ha, lo mostrava. E un refresh «lo faceva
    // comparire» perché ricaricava dallo snapshot invece che dal filo.
    //
    // Non può duplicare niente, per lo stesso motivo dell'usage: il gestore
    // SCRIVE uno stato fisso sulla tool call (`awaiting_permission` + la
    // richiesta), non accumula — riceverlo due volte lascia lo stesso stato.
    // The list itself now lives in `senderAlsoSees.ts`, with the rule for
    // adding to it and a test that counts it: it turned out to be incomplete
    // twice, and here it could not fail in a test.
    // A late frame of a turn the server closed is let through too: this SSE
    // is the next turn's, and it never carries it.
    const passaAncheAlMittente = senderAlsoSeesFrame(event);
    if (localSSESessionsRef.current.has(sessionKey) && !passaAncheAlMittente) {
      if (ownReplyClosedRef.current.has(sessionKey)) swallowedAfterReplyRef.current.add(sessionKey);
      if (event.type === 'stream:end') {
        finishStreamTokenRate(sessionKey, event.usageCompletionTokens);
        endedDuringOwnSseRef.current.add(sessionKey);
        scheduleSSEFailsafe(sessionKey);
      } else if (event.type === 'stream:error') {
        finishStreamTokenRate(sessionKey);
        endedDuringOwnSseRef.current.add(sessionKey);
        scheduleSSEFailsafe(sessionKey);
      }
      return;
    }

    // THE LAST WORDS ARE DRAWN BEFORE THE TURN CLOSES (`textPaintGate.ts`).
    // A reply that ends right behind its text brings the last chunk and the
    // end a millisecond apart: closed in the same commit, the text grew the
    // bubble in the frame the loader went and the turn jumped 27 px (card
    // 40ea050c). The end, and every frame of the session after it, waits for
    // the frame that shows those words.
    // An end that draws an interruption banner (the watchdog, the reaper) is
    // not the still end this protects: the banner grows the turn anyway, and
    // the person watching must see why it stopped in the frame it stopped.
    if (
      event.type === 'stream:end'
      && textPaintGateRef.current.isPending(sessionKey)
      && !liveInterruptionBlock({ stopCause: event.stopCause, error: event.error })
    ) {
      const queue: WSMessage[] = [event];
      heldBehindEndRef.current.set(sessionKey, queue);
      textPaintGateRef.current.afterPaint(sessionKey, () => {
        heldBehindEndRef.current.delete(sessionKey);
        for (const held of queue) handleStreamEventRef.current(held);
      });
      return;
    }

    switch (event.type) {
      case 'stream:start':
        beginStreaming(sessionKey);
        resetStreamTimeout(sessionKey); // Start timeout watchdog
        // Il nome DUREVOLE della bolla in volo, tenuto per sessione finché il
        // turno non finisce. Serve a `addMessage`: un `message:new` che arriva a
        // turno aperto con un id DIVERSO da questo non è la fine del turno, è
        // un'altra riga (l'uscita di un sotto-agente), e non deve fondersi nel
        // segnaposto vivo. Vedi il ramo di fusione in `addMessage`.
        if (event.messageId) streamMessageIdRef.current.begin(sessionKey, event.messageId);
        // Le delta del turno di PRIMA non devono atterrare dopo l'azzeramento:
        // sono già dentro la bolla che stiamo per svuotare, e ricomparirebbero
        // in testa al replay.
        if (event.reattached) liveDeltaBufferRef.current.delete(sessionKey);
        // Only create assistant placeholder if there isn't already a partial one
        // (sendMessage creates one via SSE, so WS broadcast to OTHER windows only)
        setMessages(prev => {
          const next = applyCatchupToMessages(
            prev[sessionKey] || [],
            {
              messageId: event.messageId,
              content: event.content,
              thinking: event.thinking,
              toolCalls: event.toolCalls,
              blocks: event.blocks,
            },
            generateMessageId,
            new Date().toISOString(),
          );
          return { ...prev, [sessionKey]: next };
        });
        break;

      case 'message:media':
        if (event.media?.length > 0) {
          updateLastMessage(sessionKey, {
            media: event.media,
            ...(event.mediaSizes ? { mediaSizes: event.mediaSizes } : {}),
          });
        }
        break;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- handleStreamEventRef is a stable ref mirror declared right after this callback
  }, [addToolCallToLastMessage, updateLastMessage, dropEmptyTurn, resetStreamTimeout, clearStreamTimeout, scheduleSSEFailsafe, bufferLiveDelta, flushLiveDeltas, bufferToolUpdate, flushToolUpdates, applyToolPatch, upsertMarker, beginStreaming, settleTurn, relightSettledTurn, reserveThinkingRow]);
  // The held frames run through the handler of the moment they are released.
  const handleStreamEventRef = useRefMirror(handleStreamEvent);

  // Register WebSocket handler
  const registerWSHandler = useCallback((handler: (event: WSMessage) => void) => {
    wsHandlersRef.current.add(handler);
    return () => wsHandlersRef.current.delete(handler);
  }, [wsHandlersRef]);

  // Expose handler for App to connect
  const onWSMessage = useCallback((event: WSMessage) => {
    // Handle gateway connection status
    if (event.type === 'gateway:status') {
      setGatewayConnected(!!event.connected);
    }
    // The server's word on which turns are open: the only signal the turn
    // queue leaves on (`state/serverTurn.ts`, `decideDrain`).
    if (event.type === 'turn:state') {
      // A person's Stop, on this device or another, travels WITH the close
      // (`stopped`): the server sends the close before its `stream:end`, and a
      // queue drained on the close had already left when the `user_abort`
      // came. The drain holds on it (`hold-stop`), unless the person has
      // already lifted that Stop in some window of this profile: a second
      // window used to hold again on the same close after the first had sent,
      // and the next queued message stayed there for good.
      if (noteServerTurn(event.sessionKey, event) && !event.open) drainTurnQueueRef.current?.(event.sessionKey);
    } else if (event.type === 'turn:snapshot') {
      // A socket that (re)opens: every queue may have been waiting for a turn
      // that ended while this window was not listening, including queues of
      // chats not open here.
      noteTurnSnapshot(event);
      for (const sk of storedQueueSessions()) drainTurnQueueRef.current?.(sk);
    }
    // Handle stream events directly
    if (event.type?.startsWith('stream:') || event.type === 'message:media') {
      handleStreamEvent(event);
    }
    // The durable name of a message this window sent: the row the server
    // stored with a bubble's key takes that bubble's place, whether this
    // window still streams the turn or the send already ended (a 500, a Stop,
    // a network error). Never another row with the same words, and it never
    // ADDS anything (`hooks/ownBubble.ts`).
    if (event.type === 'message:new' && event.role === 'user' && event.sessionKey && event.messageId && event.clientMessageId) {
      const { sessionKey: sk, clientMessageId: key, messageId: durableId } = event;
      setMessages(prev => {
        const rows = prev[sk];
        if (!rows) return prev;
        const next = adoptDurableMessageId(rows, key, durableId);
        return next === rows ? prev : { ...prev, [sk]: next };
      });
      // A queued item under this key went back after an error the server had
      // already stored it through (`QueuedTurn.sent`): this row is it.
      if (getTurnQueue(sk).some((item) => item.id === key)) removeTurn(sk, key);
    }
    // Forward to registered handlers
    for (const handler of wsHandlersRef.current) {
      try { handler(event); } catch (e) { console.error('[chat] ws handler threw', e); }
    }
  }, [handleStreamEvent, drainTurnQueueRef, setGatewayConnected, wsHandlersRef]);

  return { onWSMessage, registerWSHandler };
}
