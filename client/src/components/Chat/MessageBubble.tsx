import { memo, useState, useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useT, useLocale } from '../../hooks/useT';
import { Copy, Check, Pin, Brain, Pencil, ChevronLeft, ChevronRight, Clock, RotateCw, Target, Trash2, GitBranch } from 'lucide-react';
import { ReasoningOriginalButton } from './ReasoningOriginalButton';
import { PreviousVersions, PreviousVersionsButton } from './PreviousVersions';
import type { CoalescedMessage } from './coalesceToolRun';
import { reasoningTextsOf } from './reasoningTexts';
import { backgroundNoticeOf, cardBornOf, processExitOf, subagentResultOf } from './machineRow';
import { CardBornLine } from './CardBornLine';
import { ReceivedMessages } from './ReceivedMessages';
import { ShownResultsLine } from './ShownResultsLine';
import { ReplyCallsContext } from './replyCallsContext';
import { getDateSeparator } from './dateSeparator';
import { holdsSessionMessage, receivedEntries } from './sessionMessageEntry';
import type { SessionRunItem } from './sessionRuns';
import { ProcessExitRow } from './ProcessExitRow';
import { BackgroundNoticeLine } from './BackgroundNoticeLine';
import type { Topic, ChatMessage, WSMessage } from '../../types';
import type { PlanDecisionHandler } from './planDetection';
import { MessageMetaFooter } from './MessageMetaFooter';
import { isWorkOnlyAssistant } from './coalesceToolRun';
import { MessageContent, markdownComponents } from '../MessageContent';
import { MessageMarkdownContext } from './messageMarkdownContext';
import { TurnActivityIndicator } from '../MessageParts';
import { runningToolLabel } from './runningToolLabel';
import { isAwaitingHuman } from '../../../../shared/types';
import { turnIsOnlyError, turnErrorOf } from './turnError';
import { FlatToolRowsContext, TurnHeaderContext, type TurnHeaderInfo } from './turnHeaderContext';
import { isMeteredProvider, onClaudePlan, providerLabel } from '../../../../shared/provider-labels';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { isReserveStop, confirmReserve } from './reserveConfirm';
import { goalLoopRowOf } from './goalLoopRow';
import { hookNudgeOf, machineStopOf } from './machineRow';
import { messageHasView } from './viewOpens';
import { MachineStopLine } from './MachineStopLine';
import { HookNudgeLine } from './HookNudgeLine';
import { StreamTokenRateIndicator } from './StreamTokenRateIndicator';
import { isDispatchedEnvelope } from './dispatchedEnvelope';
import { isMachineWork } from './taskWorkFold';
import { TaskWorkAccordion } from './TaskWorkAccordion';
import { useTaskWorkFold } from './taskWorkFoldContext';
import { DispatchEnvelopeRow } from './DispatchEnvelopeRow';
import { useMobile } from '../../hooks/useMobile';
import { hoverRevealClass } from '../../lib/hoverReveal';
import { useLongPress } from '../../hooks/useLongPress';
import { useDismissable } from '../../hooks/useDismissable';
import { MediaSizesContext } from './mediaBox';
import { useLiveFloor } from './useLiveFloor';
import { wasWatchedLive } from './turnFold';
import '../../lib/i18n-surface-words';

// «Sono su un dispositivo touch?» si chiede a `useMobile`, e basta. Qui c'era
// una costante di MODULO valutata una volta sola all'import: un valore che non
// reagisce mai (né a un cambio di puntatore, né a un'apertura in un'altra
// finestra) e che era anche una seconda definizione di un fatto che l'app già
// conosce — cioè un modo per farle divergere.
//
// Ma la costante di modulo leggeva `(hover: none)`, e sostituirla con `isTouch`
// ha cambiato la DOMANDA, non solo la fonte: «si può toccare» non è «non c'è
// hover». Su un portatile con schermo touch sono vere entrambe, e la barra
// azioni + la riga di servizio sono rimaste inchiodate a opacity-40/60 invece
// di apparire al passaggio del mouse. Qui si legge `hasHover` per ciò che si
// NASCONDE dietro l'hover e `isTouch` per ciò che si AGGIUNGE al dito, e sullo
// stesso device possono convivere. Vedi il blocco in testa a `useMobile`.

// Detect emoji-only messages (1-5 emojis/symbols with no other text).
// ZWJ (\u200d) and VS16 (\ufe0f) are intentional allow-listed *filler*
// codepoints so emoji ZWJ sequences (\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67) and variation-selector emoji (\u270c\ufe0f)
// still pass \u2014 they are matched per-codepoint inside the quantified class, not
// as a single grapheme. The lint flag is a false positive for this usage.
// eslint-disable-next-line no-misleading-character-class
const EMOJI_REGEX = /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\u200d\ufe0f\u2713\u2714\u2715\u2716\u2718\u2022\s]{1,10}$/u;
const isEmojiOnly = (content: string): boolean => {
  const trimmed = content.trim();
  if (trimmed.length === 0 || trimmed.length > 20) return false;
  return EMOJI_REGEX.test(trimmed) && !/[a-zA-Z0-9]/.test(trimmed);
};

const formatTimestamp = (ts: string, tr: (key: string, vars?: Record<string, string | number>) => string, loc: string): string => {
  try {
    const date = new Date(ts);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return tr('chat.time.justNow');
    if (diffMin < 60) return tr('chat.time.minutesAgo', { n: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return date.toLocaleTimeString([loc], { hour: '2-digit', minute: '2-digit' });
    return date.toLocaleDateString([loc], { month: 'short', day: 'numeric' }) + ' ' + date.toLocaleTimeString([loc], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
};

interface MessageBubbleProps {
  msg: SessionRunItem;
  prev?: ChatMessage;
  idx: number;
  topic: Topic;
  copiedMsgId: string | null;
  isCompact: boolean;
  fontSize: number;
  onReply: (msg: ChatMessage) => void;
  onCopy: (msg: ChatMessage) => void;
  onTogglePin: (msg: ChatMessage) => void;
  /** La decisione presa su un piano proposto — arriva fino a <ToolCallRow>. */
  onPlanDecision?: PlanDecisionHandler;
  onRemember?: (msg: ChatMessage) => void;
  onEdit?: (msg: ChatMessage) => void;
  /** Regenerate this assistant reply as a sibling branch (host gates it off
   *  while the session is streaming). */
  onRegenerate?: (msg: ChatMessage) => void;
  /** Fork the chat into a new one from here (CHAT-FORK-04). The list passes it
   *  only to the chat's last word when that is a finished answer. */
  onFork?: () => void;
  /** Delete this message + its descendant branches. Two-click confirm is
   *  handled locally (the button arms, then fires). */
  onDeleteMessage?: (msg: ChatMessage) => void;
  onSwitchBranch?: (messageId: string, branchIndex: number) => void;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  onRetry?: () => void;
  /** True only for the last row in the list. The live turn-activity indicator
   *  is gated on this so a stale partial left earlier in the transcript (a
   *  ghost from a lost stream:end) can never paint a SECOND running indicator
   *  under the real, current turn. */
  isLast?: boolean;
  /** Which prompt of the person this bubble is in the whole thread («#50»),
   *  or undefined when it is not a person prompt or is not known yet. */
  promptNumber?: number;
  /** The calls of this answer that reply to another session (`replyCalls`). */
  answers?: string;
  /** The message just came in while the list was on screen: its row plays the
   *  entrance. False for every row of history (see `messageEntrance.ts`). */
  entering?: boolean;
}

/**
 * The work of a task turn, behind one row. Transparent everywhere else: with
 * `fold` false this renders its children and nothing more, which is why a
 * normal conversation cannot change shape by mistake.
 */
function FoldWork({ fold, msg, children }: { fold: boolean; msg: ChatMessage; children: ReactNode }) {
  if (!fold) return <>{children}</>;
  // Flat rows inside: the fold already says «N actions», a second «N actions»
  // group inside it would be the same count twice (CHAT-USAB-13).
  return (
    <TaskWorkAccordion msg={msg}>
      <FlatToolRowsContext.Provider value={true}>{children}</FlatToolRowsContext.Provider>
    </TaskWorkAccordion>
  );
}


/** pointer-events-none: purely decorative; must never win hit-tests against the
 *  floating message-action toolbars that overlap this row. */
function DateDivider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 my-3 pointer-events-none">
      <div className="flex-1 h-px bg-app-border" />
      <span className="text-mini font-medium text-app-text-muted uppercase tracking-wider">{label}</span>
      <div className="flex-1 h-px bg-app-border" />
    </div>
  );
}

export const MessageBubble = memo(function MessageBubble({
  msg,
  prev,
  idx,
  topic,
  copiedMsgId,
  isCompact,
  fontSize,
  onReply,
  onCopy,
  onTogglePin,
  onPlanDecision,
  onRemember,
  onEdit,
  onRegenerate,
  onFork,
  onDeleteMessage,
  onSwitchBranch,
  onMessage,
  onRetry,
  isLast,
  promptNumber,
  answers,
  entering,
}: MessageBubbleProps) {
  const tr = useT();
  const locale = useLocale();
  // Only inside the chat of a board task, and only on wordless machine work.
  const foldWork = useTaskWorkFold() && isMachineWork(msg);
  const turnHeader = useMemo<TurnHeaderInfo>(() => ({
    agent: topic.provider ? providerLabel(topic.provider) : undefined,
    model: msg.model ? friendlyModelLabel(msg.model) : undefined,
    durationMs: msg.latencyMs ?? undefined,
    metered: isMeteredProvider(topic.provider),
    // A turn still streaming may not carry its model yet: the chat's own, or the share would flip in under the eyes.
    onPlan: onClaudePlan(topic.provider, msg.model ?? topic.model),
    failed: !!turnErrorOf(msg),
  }), [topic.provider, topic.model, msg]);
  // I numeri del turno: se non ce n'è nemmeno uno, la riga dei metadati non ha
  // niente da dire oltre all'ora.
  const hasTurnMetrics =
    (msg.latencyMs ?? 0) > 0 ||
    (msg.usagePromptTokens ?? 0) > 0 ||
    (msg.usageCompletionTokens ?? 0) > 0 ||
    (msg.costCents ?? 0) > 0;
  // The running turn: an assistant row still `partial`, and only the LAST one
  // (a ghost partial left earlier by a lost stream:end must not paint a second
  // indicator under the real turn).
  const liveTurn = msg.role === 'assistant' && !!msg.partial && isLast !== false;
  // Is the turn stopped on a question to the human? Both sources, as before:
  // the `blocks` timeline and the legacy `toolCalls` bucket.
  const awaitingInput = useMemo(
    () => liveTurn && (
      (msg.blocks ?? []).some((b) => b.kind === 'tool' && isAwaitingHuman(b.toolCall.status))
      || (msg.toolCalls ?? []).some((tc) => isAwaitingHuman(tc.status))
    ),
    [liveTurn, msg.blocks, msg.toolCalls],
  );

  const wide = useMemo(
    () => msg.role === 'assistant' && (messageHasView(msg.blocks, msg.toolCalls) || holdsSessionMessage(msg)),
    [msg],
  );

  // Its older wordings (CHAT-REWRITE-01) live behind its menu: such a message
  // keeps its own, also right after the work of the reply it rewrote.
  const replaced = (msg as CoalescedMessage).replaced;
  const grouped = !replaced && idx > 0 && prev && prev.role === msg.role && msg.timestamp && prev.timestamp && (new Date(msg.timestamp).getTime() - new Date(prev.timestamp).getTime() < 120000);
  const dateSep = getDateSeparator(msg.timestamp, prev?.timestamp, tr, locale);
  const emojiMsg = isEmojiOnly(msg.content);
  const { isTouch, hasHover } = useMobile();

  // Long-press state for touch devices
  const [showActions, setShowActions] = useState(false);

  // Collapsed by default: the envelope is three hundred lines of instructions,
  // and it is machinery. Open on demand because a resume envelope quotes the
  // human's own message inside it.
  
  // Two-click delete confirm: first click arms (button turns red "Delete?"),
  // second click within the window fires. Auto-disarms after 3s so a stray
  // click can't linger as a loaded gun.
  const [deleteArmed, setDeleteArmed] = useState(false);
  const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (disarmTimer.current) clearTimeout(disarmTimer.current); }, []);
  const handleDeleteClick = useCallback(() => {
    if (deleteArmed) {
      if (disarmTimer.current) clearTimeout(disarmTimer.current);
      setDeleteArmed(false);
      onDeleteMessage?.(msg);
      return;
    }
    setDeleteArmed(true);
    if (disarmTimer.current) clearTimeout(disarmTimer.current);
    disarmTimer.current = setTimeout(() => setDeleteArmed(false), 3000);
  }, [deleteArmed, onDeleteMessage, msg]);

  // «Tieni premuto» = la primitiva condivisa (hooks/useLongPress). Qui c'era la
  // SECONDA copia dello stesso timer da 500ms che viveva anche in `PaneTabBar`,
  // con gli stessi due buchi: tolleranza zero sul movimento (un pixel di
  // tremolio e il gesto moriva, quindi con un dito vero spesso non partiva) e
  // nessun `touchcancel`, cioè un timer che restava armato quando il sistema si
  // prendeva il tocco. La barra si scopriva da sola qualche istante dopo.
  const longPress = useLongPress(() => setShowActions(true), { enabled: isTouch });
  // ...e si RICHIUDE. `showActions` non tornava mai false: una volta scoperta,
  // la barra di quel messaggio restava accesa fino allo smontaggio della riga, e
  // scorrendo se ne accumulavano quante ne avevi toccate. `useDismissable` la
  // chiude al primo tocco fuori e la iscrive al registro «un popover alla volta»
  // (lib/popoverRegistry), quindi tenere premuto un ALTRO messaggio spegne
  // questo — che e' come si comporta ogni altra superficie dell'app.
  const bubbleRef = useRef<HTMLDivElement>(null);
  // Kept past the end too, while this is the last answer: `useLiveFloor` says why.
  const contentRef = useLiveFloor(liveTurn, msg.role === 'assistant' && isLast !== false && wasWatchedLive(msg.id));
  useDismissable({ open: showActions, onClose: () => setShowActions(false), refs: [bubbleRef], restoreFocus: false });

  // Visibilità della barra azioni, in TRE rami e in quest'ordine — perché i due
  // fatti non sono esclusivi e su un ibrido valgono insieme:
  //  1. long-press andato a segno → piena, sempre (è la richiesta esplicita del
  //     dito, e deve vincere anche dove il mouse c'è);
  //  2. c'è un puntatore che fa hover → nascosta e rivelata dal gruppo, come su
  //     qualunque desktop;
  //  3. nessun hover → semi-visibile a riposo, altrimenti su un telefono la
  //     barra non esisterebbe finché non indovini il «tieni premuto».
  // Il ramo (2) era gated su `!isTouch`: su un portatile touch cadeva nel (3) e
  // la barra restava a opacity-40 anche col mouse sopra.
  // Un messaggio A RIPOSO non mostra niente, e il gesto e' lo stesso di tutta
  // l'app. Il ramo (3) era `opacity-40`, cioe' la barra azioni restava
  // semi-visibile su OGNI bolla: su un telefono e' un velo di icone ripetuto
  // decine di volte in una schermata, e il commento che lo giustificava diceva
  // «altrimenti la barra non esisterebbe finche' non indovini il tieni-premuto».
  // Quell'argomento e' caduto: da questa sessione «tieni premuto» e' il gesto
  // STANDARD dell'app — apre il menu di una riga di sidebar, di una tab, di un
  // gruppo, di una tessera — quindi si impara una volta e vale ovunque. Un gesto
  // che si conosce non ha bisogno di un promemoria stampato su ogni messaggio.
  // La coppia giusta (hover → si scopre; niente puntatore → sparisce DAVVERO,
  // hit-test compreso) arriva dalla regola condivisa: `lib/hoverReveal`. Il
  // percorso col dito c'e' gia' — «tieni premuto» apre la barra.
  const actionsVisibility = showActions ? 'opacity-100' : hoverRevealClass(hasHover);

  const reasoningTexts = reasoningTextsOf(msg);

  const actionBtnClass = "w-7 h-7 coarse:w-11 coarse:h-11 flex items-center justify-center text-app-text-muted hover:text-primary rounded";
  const isPinned = (topic.pinnedMessages || []).includes(msg.id);

  // THE GOAL LOOP TALKS, IT DOES NOT IMPERSONATE.
  //
  // A continuation the server sent to keep an objective alive is a `user` row
  // (the only role a provider answers), so without this branch the transcript
  // would show the person saying "Objective still open: ... continue". One
  // compact line, no bubble, no hover toolbar: it is machinery, and it reads as
  // machinery. Same for the line that says the loop stopped by itself.
  // See `goalLoopRow.ts` and server/services/goal-loop.ts.
  const goalRow = goalLoopRowOf(msg.blocks);
  if (goalRow) {
    return (
      <div
        data-testid="goal-loop-row"
        data-goal-loop={goalRow.kind === 'nudge' ? `nudge:${goalRow.attempt}` : `stop:${goalRow.reason}`}
        className="my-1 flex items-center justify-center gap-1.5 px-2 text-mini text-app-text-muted"
      >
        <Target size={11} className="flex-shrink-0" />
        <span className="truncate">
          {goalRow.kind === 'nudge'
            ? tr('goal.loop.continuing', { n: String(goalRow.attempt) })
            : goalRow.reason === 'capped'
              ? tr('goal.loop.capped')
              : tr('goal.loop.stalled')}
        </span>
      </div>
    );
  }

  // THE USER'S TURN-END HOOK TALKS, IT DOES NOT IMPERSONATE EITHER. The turn
  // a hook asked for (`{"decision":"block"}`, HOOKS-04) is a `user` row for
  // the same reason as the goal's: one compact line with what the hook said,
  // the full text in the tooltip. See server/services/hook-continuation.ts.
  const hookNudge = hookNudgeOf(msg.blocks, msg.content);
  if (hookNudge) return <HookNudgeLine attempt={hookNudge.attempt} firstLine={hookNudge.firstLine} content={msg.content} />;

  // A TURN THE MACHINE STOPPED BEFORE IT SAID ANYTHING: a land, a
  // delegation's deadline, the stall judge. The row exists only so the chat
  // does not end on an unanswered message, which would offer Retry and pay
  // for a turn that redoes work already on main. One neutral line, no retry.
  // See server/lib/machine-stop-notice.ts.
  const machineStop = machineStopOf(msg.blocks);
  if (machineStop) return <MachineStopLine cause={machineStop} closed={backgroundNoticeOf(msg.blocks)} />;

  // What the chat's background work changed: a config change waiting for it,
  // or the work a clock closed. A service line (server/lib/background-notice.ts).
  const backgroundNotice = backgroundNoticeOf(msg.blocks);
  if (backgroundNotice) return <BackgroundNoticeLine notice={backgroundNotice} />;

  const cardBorn = cardBornOf(msg.blocks);
  if (cardBorn) return <CardBornLine card={cardBorn} />;

  // WHAT ANOTHER SESSION WROTE IS NOT THE PERSON'S EITHER: a chat, a card, a
  // channel, a sub-agent's result, an automation. One row, the same for all of
  // them, and never a bubble (CHAT-AGENTMSG-03).
  if (msg.sessionRun || receivedEntries(msg)) {
    return (
      <div ref={bubbleRef}>
        {dateSep && <DateDivider label={dateSep} />}
        <MessageMarkdownContext.Provider value={markdownComponents}>
          <ReceivedMessages msg={msg} fontSize={fontSize} answers={answers} pinned={isPinned} onTogglePin={onTogglePin} onReply={onReply} />
        </MessageMarkdownContext.Provider>
      </div>
    );
  }

  // THE BOARD'S ENVELOPE TALKS, IT DOES NOT IMPERSONATE. The row itself lives
  // in `DispatchEnvelopeRow`, shared with the card's conversation: two surfaces
  // draw it, and a service line that looks different in each is a second thing
  // to learn. See `dispatchedEnvelope.ts` for the rule that recognises it.
  if (isDispatchedEnvelope(msg.blocks)) {
    return <DispatchEnvelopeRow messageId={msg.id} content={msg.content} />;
  }

  // The end of a command this chat launched: the machine's report that woke
  // the agent, not the person's words (server/lib/process-exit-wake.ts).
  const processExit = processExitOf(msg.blocks);
  if (processExit) return <ProcessExitRow messageId={msg.id} block={processExit} content={msg.content} />;

  // The late wake of a provider hold: its results are already above.
  const shownResults = subagentResultOf(msg.blocks);
  if (shownResults) return <ShownResultsLine messageId={msg.id} block={shownResults} />;

  return (
    <div
      // Riga del messaggio identificabile per RUOLO e per id: senza, contare "le
      // bolle dell'assistente" in un test voleva dire agganciarsi a una classe di
      // layout, che cambia col design. Serve, fra l'altro, a provare che un turno
      // fermato prima di produrre qualcosa non lascia una bolla vuota.
      data-testid="chat-message"
      data-role={msg.role}
      data-message-id={msg.id}
      // IL CALLOUT DI iOS NON DEVE PARTIRE DURANTE I 500 ms.
      //
      // Era l'unico elemento con long-press senza niente addosso: sul telefono,
      // mentre il timer del gesto scorre, WebKit apre la sua lente + il menu
      // «Copia/Cerca» sopra il testo, e la barra azioni arriva sotto a un menu
      // di sistema che non abbiamo chiesto.
      //
      // Ma qui il testo È il contenuto, e un `select-none` secco costerebbe la
      // selezione col mouse — cioè lo stesso errore che questo giro sta
      // chiudendo (trattare «touch» come se escludesse il puntatore). Quindi
      // due cose distinte:
      //  · `-webkit-touch-callout: none` SEMPRE: toglie il menu di sistema e
      //    non costa un pixel a chi ha un mouse (su desktop non esiste proprio);
      //  · `select-none` solo dove NON c'è hover, cioè sul telefono, dove il
      //    «tieni premuto» è l'unica strada per la barra azioni — e per copiare
      //    il testo c'è il bottone Copia lì dentro. Su un ibrido (touch + mouse)
      //    la selezione resta: lì il gesto convive col puntatore.
      ref={bubbleRef}
      className={`${emojiMsg ? 'mb-1' : isCompact ? 'mb-1' : 'mb-1.5'} ${isTouch && !hasHover ? 'select-none' : ''}`}
      style={{ WebkitTouchCallout: 'none' }}
      // Il segno che la pressione è stata registrata: su iPhone `haptic()` è un
      // no-op, quindi senza questo mezzo secondo di attesa sarebbe cieco.
      data-pressing={longPress.pressed || undefined}
      {...longPress.handlers}
      // L'ECO DEL LONG-PRESS SI MANGIA QUI, ESPLICITAMENTE.
      //
      // Prima `consumeClick()` non veniva chiamato MAI: reggeva solo perché
      // questo wrapper non aveva `onClick` e il `preventDefault()` di
      // `useLongPress.onTouchEnd` sopprime il clic sintetico. Due condizioni
      // implicite, e la prima cade al primo handler che qualcuno aggiunge qui —
      // che a quel punto sparerebbe subito dopo l'apertura della barra azioni.
      // Chiamandolo il contratto diventa visibile e il flag non resta armato:
      // fase di bubbling e nessuno `stopPropagation`, quindi i bottoni della
      // barra (che sono discendenti e hanno già eseguito il loro handler) non
      // perdono un clic.
      onClick={() => { if (longPress.consumeClick()) return; }}
    >
      {dateSep && <DateDivider label={dateSep} />}

      <div
        className={`group flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'} ${!grouped && entering ? 'message-appear' : ''} ${grouped && isCompact ? 'mt-0.5' : ''}`}
      >
        {/* «#50»: which prompt of the person this is, in the whole thread.
            Beside the bubble at its top, always on (not a hover detail): it is
            how you find «the one I asked around the fortieth» when scrolling
            back. Out of the bubble's own box, so its height never changes. */}
        {msg.role === 'user' && promptNumber != null && (
          <span
            data-testid="prompt-number"
            className="self-start mt-2 mr-1.5 flex-shrink-0 select-none text-mini tabular-nums text-app-text-muted"
            title={tr('chat.message.promptNumber', { n: promptNumber })}
          >
            #{promptNumber}
          </span>
        )}
        <div
          // NO overflow-hidden here: this div is the containing block of the
          // absolutely-positioned hover toolbar below (`bottom-full` = above the
          // top edge), so clipping here made the toolbar invisible AND
          // unclickable — clicks fell through to the previous list row. Content
          // clipping lives on the inner bubble div (which has its own
          // overflow-hidden + overflow-wrap), so wide code/links still wrap.
          //
          // Only the user's own messages are boxed into a bubble, so only
          // they need the 85% cap to look like a bubble; assistant replies
          // have no card to constrain and get the full row width instead.
          className={`relative flex flex-col min-w-0 ${wide ? 'w-full' : ''}`}
          // Same cap on the phone. It used to be `calc(100vw - 5rem)` there,
          // from when the sidebar sat beside the chat on a phone: with the
          // sidebar now an overlay it only took 64px off every reply, and a
          // table cut at the edge with empty room on its right.
          style={{ maxWidth: msg.role === 'user' ? '85%' : '100%' }}
        >
          {/* A pinned message carries the mark outside the hover too (CMDUI-10):
              it stays in the agent's context, and that is worth seeing. Out of
              the flow, so the row does not move when it comes and goes. */}
          {isPinned && (
            <span
              data-testid="message-pinned-mark"
              role="img"
              aria-label={tr('chat.message.pinnedMark')}
              className={`pointer-events-none absolute -top-1.5 ${msg.role === 'user' ? '-left-1.5' : '-right-1.5'} z-[1] text-yellow-500`}
            >
              <Pin size={11} className="fill-current" />
            </span>
          )}
          {/* Floating action toolbar. w-max: an absolute box shrinks to its
              containing block, so on a short bubble flex-wrap stacked the buttons
              in rows that climbed under the pane header. The toolbar takes its own
              width and wraps only when the viewport (max-w) is narrower than it. */}
          {/* A grouped reply has no toolbar of its own: only «Original» appears on it, and only when translated. */}
          {grouped && msg.role === 'assistant' && msg.id && reasoningTexts.length > 0 && (
            <div className={`absolute right-0 top-0 z-10 transition-opacity ${actionsVisibility}`}>
              <ReasoningOriginalButton messageId={msg.id} texts={reasoningTexts} className={`${actionBtnClass} bg-elevated dark:bg-app-surface`} />
            </div>
          )}
          {!grouped && (
            <div data-testid="message-toolbar" className={`absolute bottom-full mb-1 ${msg.role === 'user' ? 'right-1' : 'left-1'} flex flex-wrap items-center gap-0.5 w-max max-w-[calc(100vw-1rem)] z-10 transition-opacity ${actionsVisibility} bg-elevated dark:bg-app-surface rounded-lg shadow-sm border border-app-border-light px-1 py-0.5`}>
              {msg.role === 'user' && onEdit && (
                <button onClick={() => onEdit(msg)} className={actionBtnClass} title={tr('chat.message.edit')} aria-label={tr('chat.message.editAria')}>
                  <Pencil size={14} />
                </button>
              )}
              <button onClick={() => onReply(msg)} className={actionBtnClass} title={tr('chat.message.reply')} aria-label={tr('chat.message.reply')}>↩</button>
              <button onClick={() => onCopy(msg)} className={actionBtnClass} title={tr('chat.message.copy')} aria-label={tr('chat.message.copyAria')}>
                {copiedMsgId === msg.id ? <Check size={14} className="text-emerald-500" /> : <Copy size={14} />}
              </button>
              {msg.role === 'assistant' && msg.id && reasoningTexts.length > 0 && (
                <ReasoningOriginalButton messageId={msg.id} texts={reasoningTexts} className={actionBtnClass} />
              )}
              {replaced && (
                <PreviousVersionsButton messageId={msg.id} count={replaced.length} className={actionBtnClass} />
              )}
              <button onClick={() => onTogglePin(msg)} aria-pressed={isPinned} className={`w-7 h-7 coarse:w-11 coarse:h-11 flex items-center justify-center rounded ${isPinned ? 'text-yellow-500' : 'text-app-text-muted hover:text-yellow-500'}`} title={tr('chat.message.pin')} aria-label={tr('chat.message.pinAria')}>
                <Pin size={14} />
              </button>
              {msg.role === 'assistant' && onRemember && (
                <button onClick={() => onRemember(msg)} className="w-7 h-7 coarse:w-11 coarse:h-11 flex items-center justify-center text-app-text-muted hover:text-purple-500 rounded" title={tr('chat.message.remember')} aria-label={tr('chat.message.rememberAria')}>
                  <Brain size={14} />
                </button>
              )}
              {msg.role === 'assistant' && onRegenerate && !msg.partial && (
                <button
                  onClick={() => onRegenerate(msg)}
                  className={actionBtnClass}
                  title={tr('chat.message.regenerate')}
                  aria-label={tr('chat.message.regenerateAria')}
                  data-testid="msg-action-regenerate"
                >
                  <RotateCw size={14} />
                </button>
              )}
              {onFork && (
                <button
                  onClick={onFork}
                  className={actionBtnClass}
                  title={tr('chat.message.fork')}
                  aria-label={tr('chat.message.forkAria')}
                  data-testid="msg-action-fork"
                >
                  <GitBranch size={14} />
                </button>
              )}
              {onDeleteMessage && !msg.partial && (
                <button
                  onClick={handleDeleteClick}
                  className={`h-7 coarse:h-11 flex items-center justify-center rounded transition-colors ${
                    deleteArmed
                      ? 'px-1.5 coarse:px-3 gap-1 text-red-600 dark:text-red-400 bg-red-500/10 text-mini font-medium'
                      : 'w-7 coarse:w-11 text-app-text-muted hover:text-red-500'
                  }`}
                  title={deleteArmed ? tr('chat.message.deleteArmed') : tr('chat.message.delete')}
                  aria-label={deleteArmed ? tr('chat.message.deleteConfirmAria') : tr('chat.message.deleteAria')}
                  data-testid="msg-action-delete"
                >
                  <Trash2 size={14} />
                  {deleteArmed && tr('chat.message.deleteQuestion')}
                </button>
              )}
            </div>
          )}
          {isEmojiOnly(msg.content) ? (
            <div className="text-display-md leading-none py-0.5">
              {msg.content.trim()}
            </div>
          ) : (
          <div
            // Assistant replies are no longer wrapped in a card (no bg, no
            // padding, no rounding) so long responses get the full row width
            // to breathe — only the user's own messages keep the bubble look.
            //
            // Nemmeno un turno FALLITO viene più incorniciato per intero. La
            // scatola ambra qui dentro avvolgeva tutto — prosa, cronologia dei
            // tool, media — e si accendeva guardando `content`, che è la colonna
            // che il client NON stampa quando ci sono i blocchi: il risultato
            // erano turni riusciti bordati di giallo senza una parola che
            // dicesse perché. Il verdetto ora è una riga sua, in cima al
            // contenuto (`TurnErrorBanner` in MessageContent).
            className={`text-prose leading-relaxed overflow-hidden ${
              msg.role === 'user'
                // Grigio di sistema, non il blu del marchio: in quest'app il
                // blu è l'accento delle azioni e del caricamento, e un
                // messaggio non è un'azione. Stessa regola per cui la
                // selezione è neutra. Niente `shadow-sm`: su un grigio chiaro
                // l'ombra sporca invece di staccare — basta il gradino di tinta.
                ? `px-3 py-2 user-bubble bg-app-user-bubble text-app-text ${grouped ? 'rounded-2xl rounded-tr-md' : 'rounded-2xl'}`
                : 'text-app-text'
            }`}
            style={{ fontSize: `${fontSize}px`, overflowWrap: 'break-word', wordBreak: 'break-word' }}
          >
            <div ref={contentRef} className="message-content">
              {replaced && <PreviousVersions messageId={msg.id} versions={replaced} />}
              {/* In a task chat the machine work of the turn goes behind ONE
                  closed row; everywhere else this is the transcript as it has
                  always been. `isMachineWork` decides, and the accordion opens
                  onto exactly these same rows. */}
              <TurnHeaderContext.Provider value={turnHeader}>
              <FoldWork fold={foldWork} msg={msg}>
              <MediaSizesContext.Provider value={msg.mediaSizes}>
              <ReplyCallsContext.Provider value={answers}>
              <MessageContent
                content={msg.content}
                role={msg.role}
                thinking={msg.thinking}
                toolCalls={msg.toolCalls}
                blocks={msg.blocks}
                media={msg.media}
                partial={msg.partial}
                onPlanDecision={onPlanDecision}
                sessionKey={topic.sessionKey}
                messageId={msg.id}
                runnable
              />
              </ReplyCallsContext.Provider>
              </MediaSizesContext.Provider>
              </FoldWork>
              </TurnHeaderContext.Provider>
            </div>
          </div>
          )}
          {/* Il bottone che rimanda il messaggio rimasto senza risposta.
              `handleRetry` (ChatPane) ripesca l'ultimo turno dell'utente e lo
              rispedisce: è il motivo per cui i cartelli d'errore possono
              permettersi di dire «il tuo messaggio è ancora qui».
              Il cancello NON è «c'è un errore»: è «c'è SOLO un errore». Un turno
              che ha risposto e poi è inciampato non si ripara rimandandolo — se
              ne farebbe un secondo, a pagamento, sopra uno che è già lì. Il
              cartello dice che qualcosa è andato storto; solo l'assenza di
              lavoro dice che c'è da rifarlo. */}
          {/* The reserve asks before it is spent: the account engine stopped
              the turn on the last subscription. The user's yes unlocks it until
              the first reset and sends the message again; without that yes
              nothing goes out (15/11). */}
          {onRetry && msg.role === 'assistant' && turnIsOnlyError(msg) && isReserveStop(turnErrorOf(msg)) && (
            <button
              onClick={() => { void confirmReserve().then((ok) => { if (ok) onRetry(); }); }}
              data-testid="message-reserve-continue"
              title={tr('chat.reserve.continueTitle')}
              className="mt-1.5 mr-1.5 px-3 py-1 text-compact leading-4 font-medium rounded-lg bg-amber-500 text-white hover:bg-amber-600 transition-colors"
            >
              {tr('chat.reserve.continue')}
            </button>
          )}
          {onRetry && msg.role === 'assistant' && turnIsOnlyError(msg) && (
            <button
              onClick={onRetry}
              data-testid="message-retry"
              title={tr('msg.resend')}
              className="mt-1.5 px-3 py-1 text-compact leading-4 font-medium rounded-lg bg-amber-100 dark:bg-amber-800/40 text-amber-800 dark:text-amber-200 hover:bg-amber-200 dark:hover:bg-amber-700/50 transition-colors"
            >
              ↻ {tr('common.retry')}
            </button>
          )}
          {/* Queued indicator for offline messages */}
          {msg.role === 'user' && (msg.queued || msg.partial) && (
            <div className="text-mini text-amber-500 mt-0.5 text-right">
              {tr('chat.message.queued')}
            </div>
          )}
          {/* Branch navigation arrows */}
          {onSwitchBranch && msg.siblingCount != null && msg.siblingCount > 1 && (
            <div className={`flex items-center gap-1 mt-0.5 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
              <button
                onClick={() => {
                  const current = msg.activeBranchIndex ?? 0;
                  if (current > 0) onSwitchBranch(msg.id, current - 1);
                }}
                disabled={(msg.activeBranchIndex ?? 0) === 0}
                className="w-5 h-5 flex items-center justify-center text-app-text-muted hover:text-app-text disabled:opacity-30 disabled:cursor-default rounded transition-colors"
                aria-label={tr('chat.branch.previous')}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="text-mini text-app-text-muted font-medium tabular-nums min-w-[2ch] text-center">
                {(msg.activeBranchIndex ?? 0) + 1}/{msg.siblingCount}
              </span>
              <button
                onClick={() => {
                  const current = msg.activeBranchIndex ?? 0;
                  if (current < (msg.siblingCount ?? 1) - 1) onSwitchBranch(msg.id, current + 1);
                }}
                disabled={(msg.activeBranchIndex ?? 0) >= (msg.siblingCount ?? 1) - 1}
                className="w-5 h-5 flex items-center justify-center text-app-text-muted hover:text-app-text disabled:opacity-30 disabled:cursor-default rounded transition-colors"
                aria-label={tr('chat.branch.next')}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
          {/* La riga di servizio del messaggio: l'ora e — sulle risposte finite
              — durata, token e costo, che prima erano una SECONDA riga sempre
              accesa sopra questa (e su pane strette andava pure a capo, perché
              le voci sono fino a sei).
              Sta IN FLUSSO, e ci è tornata dopo un giro sbagliato.
              Era stata messa fuori flusso (`absolute top-full`) per non
              prendersi ~18px invisibili sotto ogni messaggio — un peso che
              contava quando ogni singola tool call era un MESSAGGIO suo, cioè
              venti righe per turno. Da quando le corse di tool si fondono in un
              item solo (`coalesceToolRun`) le righe per turno sono tre, e il
              conto non regge più il prezzo: fuori flusso questa riga finiva
              SOPRA il messaggio successivo, e da quando porta anche durata,
              token e costo la sovrapposizione si legge benissimo.
              Fra uno spazio onesto e una riga che copre il testo di sotto si
              sceglie lo spazio. `min-h` fissa: la riga occupa la stessa altezza
              accesa e spenta, quindi il passaggio del mouse non rimisura niente
              — che era l'altra metà del motivo per cui era finita fuori flusso.
              Mai a capo: se un giorno non ci sta, scorre. */}
          {/* La riga esiste per i numeri del TURNO. Su una corsa di sola azione
              non ce ne sono — la durata di ogni passo sta già in fondo alla sua
              riga di tool — e da quando i messaggi di solo lavoro si fondono
              ognuna di quelle corse è un messaggio: si riservavano quattordici
              pixel ciascuna per ripetere in hover un numero già in chiaro.
              Il confine è avere i numeri, non avere la prosa: un turno fermo su
              una domanda è senza prosa ma si CHIUDE come un messaggio finito,
              con la sua durata e il suo costo, e quella riga gli serve. */}
          {/* THE LIVE TURN INDICATOR LIVES ON THIS SAME ROW, and that is the
              whole point of where it sits. It used to be the last line INSIDE
              the bubble and vanished at the end of the turn: the bubble lost
              17px (576 -> 559, measured in WebKit on 23/09), the browser
              clamped the pinned scroll 16px up and the pin brought it back 6px
              a frame later. That is the "chat goes up and down" at the end of
              every answer. Here the row is the same height in both states, so
              the swap from "working" to "time, duration, cost" moves nothing.
              While live it is always visible, not on hover: it is the only
              sign that the turn is running. */}
          {liveTurn && (
            <div
              data-testid="message-meta-row"
              data-live="true"
              // This box and the loader inside it have the finished row's 14px, so
              // the end of the turn moves nothing (chat-turn-end-still) and nothing
              // spills over the row below (chat-turn-row-clear).
              // Parked on a question, the closing strip (tokens, cache, cost)
              // joins this row and wraps wherever the PANE is narrow (a phone,
              // or a desktop pane resized thin): inside a 14px box those lines
              // spilled over the goal bar below. So the waiting row grows with
              // its content at every width, not under a viewport breakpoint,
              // which a narrow pane on a wide screen never crosses. The fixed
              // box is for the working <-> finished swap; entering and leaving
              // the wait already moves the page (the question card arrives,
              // the answer is appended), so growing here adds no jump of its own.
              className={`text-mini mt-0.5 flex items-start justify-start${
                awaitingInput ? ' min-h-3.5 flex-wrap' : ' h-3.5 whitespace-nowrap'
              }`}
            >
              <TurnActivityIndicator
                inMetaLine
                since={Date.parse(msg.timestamp)}
                sessionKey={topic.sessionKey}
                topicId={topic.id}
                onMessage={onMessage}
                awaitingInput={awaitingInput}
                promptTokens={msg.usagePromptTokens}
                completionTokens={msg.usageCompletionTokens}
                costCents={msg.costCents}
                quotaPct={msg.quotaPct}
                provider={topic.provider}
                cacheReadTokens={msg.cacheReadTokens}
                cacheCreationTokens={msg.cacheCreationTokens}
                cacheCreation1hTokens={msg.cacheCreation1hTokens}
                model={msg.model}
                runningTool={runningToolLabel(msg, tr)}
              />
            </div>
          )}
          {!liveTurn && (!isWorkOnlyAssistant(msg) || hasTurnMetrics) && msg.timestamp && !(msg.role === 'user' && (msg.queued || msg.partial)) && (
            <div
              data-testid="message-meta-row"
              // EXACTLY 14px, the live row's box: `min-h` let the 11px text's
              // inherited 16.5px line grow it, and the swap from the live row
              // pushed the transcript up 2.5px at every end of turn (card
              // 40ea050c, `chat-turn-end-still`).
              // Time, duration and consumption are always visible (CHAT-USAB-05);
              // the rest fades in on hover inside this same line, and on a touch
              // screen it lives in the sheet a tap opens.
              className={`text-mini leading-[14px] text-app-text-muted mt-0.5 h-3.5 flex items-center gap-x-3 whitespace-nowrap ${
                msg.role === 'user' ? 'justify-end' : 'justify-start'
              }`}
            >
              <span data-testid="message-time" className="flex flex-shrink-0 items-center gap-1">
                <Clock size={11} aria-hidden="true" />
                {formatTimestamp(msg.timestamp, tr, locale)}
              </span>
              {msg.role === 'assistant' && !msg.partial && (
                <MessageMetaFooter
                  variant="inline"
                  latencyMs={msg.latencyMs}
                  promptTokens={msg.usagePromptTokens}
                  cacheReadTokens={msg.cacheReadTokens}
                  cacheCreationTokens={msg.cacheCreationTokens}
                  cacheCreation1hTokens={msg.cacheCreation1hTokens}
                  model={msg.model}
                  completionTokens={msg.usageCompletionTokens}
                  costCents={msg.costCents}
                  quotaPct={msg.quotaPct}
                  provider={topic.provider}
                  // The rate is the session's LAST turn: only its bubble says it.
                  rate={isLast ? <StreamTokenRateIndicator sessionKey={topic.sessionKey} /> : null}
                  onCopy={grouped ? () => onCopy(msg) : undefined}
                  copied={copiedMsgId === msg.id}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
