/**
 * QUELLO CHE HAI SCRITTO E NON È ANCORA PARTITO — in UN posto solo.
 *
 * La coda del turno (`state/chatQueue.ts`) si vedeva DUE volte: come bolle in
 * fondo al trascritto (mute: si leggevano e basta) e come badge a scomparsa
 * sopra il composer, che era l'unico posto da cui si potesse correggere una
 * riga, buttarla, svuotare tutto o non aspettare la fine del turno. Due
 * rappresentazioni della stessa coda, a due centimetri l'una dall'altra, con la
 * stessa parola scritta sopra: chi guardava la chat vedeva il messaggio due
 * volte e non sapeva quale delle due fosse quello vero.
 *
 * Ne resta UNA, ed è quella che dice la verità sul posto: il messaggio dove
 * finirà quando partirà. Tutto quello che il badge sapeva fare vive qui, sulla
 * bolla che riguarda:
 *
 *   - **correggere** — click sul testo, si edita in loco (`Invio` salva,
 *     `Esc` annulla). Il pannello faceva scrivere in una textarea staccata dal
 *     posto in cui il messaggio sarebbe apparso;
 *   - **buttare** — la X sulla riga;
 *   - **send now**: when the running turn takes messages, hands them to it
 *     without stopping anything; «stop and send» stops the turn and fires the
 *     queue, and is the only button when the turn takes none. Shown with the
 *     turn IDLE too: a queue that no `stream:end` ever released
 *     (reload, relaunch, socket lost for a second) used to sit in the
 *     transcript with no control that could fire it;
 *   - **svuotare** — solo quando le righe sono più d'una: con una riga sola la
 *     X di quella riga È lo svuota, e due bottoni per la stessa azione sono un
 *     bivio finto.
 *
 * Si distinguono per SOTTRAZIONE, non per colore: stessa scocca e stessa tinta
 * della bolla utente, inchiostro più tenue, bordo tratteggiato. Il tratteggio è
 * la differenza che si legge senza leggere — un contorno interrotto è una cosa
 * non ancora chiusa. La tinta resta `bg-app-user-bubble` e NON l'accento: in
 * quest'app il blu è il colore delle azioni, e un messaggio non è un'azione
 * (stessa regola della bolla utente, `MessageBubble`).
 */

import { useEffect, useRef, useState } from 'react';
import { Send, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { isCommand, type QueuedTurn } from '../../state/chatQueue';
import { carriesAnswer, joinOpenQuestionParts, splitOpenQuestionAnswers } from '../../../../shared/open-questions';
import { MessageWithAnswers } from './QuestionAnswer';
import { useTextDraft } from '../../hooks/useTextDraft';
import { PressArea } from '../../ui/primitives/Bare';
import { encodeMentions, mentionsIn, plainMentions } from '../../../../shared/mention';
import { DraftConflict } from '../Shared/DraftConflict';

export interface QueuedTurnsProps {
  turns: QueuedTurn[];
  isMobile: boolean;
  /** Correggi una riga in attesa. Per ID: la testa può partire mentre scrivi. */
  onUpdate?: (id: string, content: string) => void;
  onRemove?: (id: string) => void;
  onClear?: () => void;
  /** Stops the turn in flight (if any) and fires the queue now. See ChatPane. */
  onSendNow?: () => void;
  /** Hands the queue to the running turn without stopping it. Present only while that turn takes messages. */
  onSteer?: () => void;
  /** A turn is still in flight: only changes what the button promises (stop it or not). */
  busy?: boolean;
  /** The queue could not be written to storage (quota): a reload would lose it. */
  unsaved?: boolean;
}

export function QueuedTurns({ turns, isMobile, onUpdate, onRemove, onClear, onSendNow, onSteer, busy, unsaved }: QueuedTurnsProps) {
  const t = useT();
  if (turns.length === 0) return null;
  const unsent = turns.filter((turn) => !turn.steer);
  const waiting = unsent.length;
  const takesMessages = !!busy && !!onSteer;
  // A command at the head of the queue never joins the running turn: its bubble says so.
  const canSteer = takesMessages && !!unsent[0] && !isCommand(unsent[0].content);
  return (
    // `chat-measure` because this block renders in Virtuoso's Footer, OUTSIDE
    // the list that carries the reading column (MessageList `ChatList`).
    // Without it the queued rows spread over the whole pane: on a pane wider
    // than the column the bubble ended past the right edge of every sent
    // message and of the composer. With it, plus the same `px-4`/`px-2` as a
    // message row, a queued line ends exactly where a sent one does.
    <div data-testid="queued-bubbles" className={`chat-measure ${isMobile ? 'px-2' : 'px-4'}`}>
      {unsaved && (
        <div role="alert" data-testid="queue-unsaved" className="mb-1 text-mini text-red-500">
          {t('chat.queue.unsaved')}
        </div>
      )}
      {turns.map((turn) => (
        <QueuedBubble
          key={turn.id}
          turn={turn}
          onUpdate={onUpdate}
          onRemove={onRemove}
          onInterrupt={onSendNow}
          sayCommandWaits={takesMessages && isCommand(turn.content)}
        />
      ))}
      {/* La riga delle azioni che valgono per TUTTA la coda, non per una bolla.
          Sta sotto l'ultima e allineata a destra come loro: è il seguito della
          colonna di ciò che sta per partire, non una barra di strumenti. */}
      {waiting > 0 && (onSendNow || onClear) && (
        <div className="mt-1 flex items-center justify-end gap-3 coarse:gap-7 pr-1">
          {/* Prima dello «svuota» e non dopo: l'azione che costruisce viene
              prima di quella che butta. */}
          {canSteer && (
            <PressArea
              onClick={onSteer}
              data-testid="queue-steer"
              className="inline-flex items-center gap-1 coarse:min-h-11 text-mini font-medium text-primary hover:text-primary-hover transition-colors"
              title={t('chat.queue.steerTitle')}
            >
              <Send size={11} className="flex-shrink-0" />
              {t('chat.queue.sendNow')}
            </PressArea>
          )}
          {onSendNow && (
            <button
              type="button"
              onClick={onSendNow}
              data-testid="queue-send-now"
              data-queue-busy={busy ? 'true' : 'false'}
              className={`inline-flex items-center gap-1 coarse:min-h-11 text-mini font-medium transition-colors ${canSteer ? 'text-app-text-muted hover:text-app-text' : 'text-primary hover:text-primary-hover'}`}
              title={t(busy ? 'chat.queue.sendNowTitle' : 'chat.queue.sendNowIdleTitle')}
            >
              {!canSteer && <Send size={11} className="flex-shrink-0" />}
              {t(busy ? 'chat.queue.interruptSend' : 'chat.queue.sendNow')}
            </button>
          )}
          {/* Con UNA riga sola la sua X è già lo svuota. */}
          {onClear && waiting > 1 && (
            <button
              type="button"
              onClick={onClear}
              data-testid="queue-clear"
              className="coarse:min-h-11 text-mini text-app-text-muted hover:text-red-500 transition-colors"
              title={t('chat.queue.clearTitle')}
            >
              {t('chat.queue.clear')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Una riga in attesa. In lettura è una bolla; al click diventa il campo in cui
 * l'hai scritta, nella stessa posizione e con la stessa misura — così correggere
 * non sposta niente sotto gli occhi.
 *
 * The answer to an open question reads here as it will once sent («question →
 * answer», `MessageWithAnswers`): only the answer is a field, and the lead the
 * agent needs is written back around it.
 */
function QueuedBubble({
  turn,
  onUpdate: update,
  onRemove: remove,
  onInterrupt,
  sayCommandWaits,
}: {
  turn: QueuedTurn;
  onUpdate?: (id: string, content: string) => void;
  onRemove?: (id: string) => void;
  onInterrupt?: () => void;
  sayCommandWaits?: boolean;
}) {
  const t = useT();
  // Handed to the running turn: no longer ours to change or take back.
  const onUpdate = turn.steer ? undefined : update;
  const onRemove = turn.steer ? undefined : remove;
  const parts = splitOpenQuestionAnswers(turn.content);
  /** Which part is being edited: a message can join typed text and answers. */
  const [editing, setEditing] = useState<number | null>(null);

  const commit = (index: number, next: string) => {
    setEditing(null);
    const kept = parts.flatMap((p, i) => {
      if (i !== index) return [p];
      if (!next) return [];
      return [p.kind === 'answer' ? { ...p, answer: next } : { ...p, text: next }];
    });
    if (kept.length === 0) { onRemove?.(turn.id); return; }
    const content = joinOpenQuestionParts(kept);
    if (content !== turn.content) onUpdate?.(turn.id, content);
  };

  // A waiting line reads and edits as words; what it cites is written back on saving.
  const editable = (text: string, index: number) => (editing === index ? (
    <QueuedField draftKey={`queued:${turn.id}:${index}`} initial={plainMentions(text)} onCommit={(next) => commit(index, encodeMentions(next, mentionsIn(text)))} onCancel={() => setEditing(null)} />
  ) : (
    <button
      type="button"
      data-testid="queued-bubble-edit"
      onClick={() => onUpdate && setEditing(index)}
      className={`block w-full text-left ${onUpdate ? 'cursor-text' : 'cursor-default'}`}
      title={onUpdate ? t('chat.queue.editTitle') : undefined}
    >
      <span className="block whitespace-pre-wrap break-words">{plainMentions(text)}</span>
    </button>
  ));

  return (
    <div className="group flex items-start justify-end gap-1 mt-1.5">
      {onRemove && editing === null && (
        // A flex sibling of the bubble, so it can neither cover the bubble nor
        // leave the row: the bubble shrinks (min-w-0) to make room for it.
        // It used to be `absolute -left-6` inside the bubble, and that never
        // applied: `.tap-expand` then set `position: relative` outside any
        // cascade layer, which beat Tailwind's `absolute`, so the X fell into
        // the bubble's flow and `-left-6` only pushed it onto the dashed border.
        // `coarse:opacity-100` / `group-focus-within` keep it reachable with a
        // finger or the keyboard, which have no hover state to reveal it.
        <button
          type="button"
          data-testid="queued-bubble-remove"
          onClick={() => onRemove(turn.id)}
          title={t('chat.queue.removeTitle')}
          aria-label={t('chat.queue.removeTitle')}
          className="tap-expand flex-shrink-0 mt-2 p-1 rounded text-app-text-muted opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 coarse:opacity-100 hover:text-red-500 transition-opacity"
        >
          <X size={12} />
        </button>
      )}
      {/* The dashes are an outline, not a border: a border takes 2 px from the
          text, which would wrap elsewhere the moment the message is sent. */}
      <div
        data-testid="queued-bubble"
        data-queued-id={turn.id}
        className="relative max-w-[85%] min-w-0 px-3 py-2 rounded-2xl outline-1 outline-dashed -outline-offset-1 outline-app-border bg-app-user-bubble/60 text-prose leading-relaxed text-app-text-secondary"
        title={editing === null && !turn.steer ? t('chat.queue.waitingTitle') : undefined}
      >
        {carriesAnswer(parts)
          ? <MessageWithAnswers parts={parts} renderText={editable} renderAnswer={editable} />
          : editable(turn.content, 0)}
        {/* «da inviare», non «in coda»: la lista di cose da fare dell'agente
            diceva anche lei «in coda», e due strisce affiancate col nome della
            stessa cosa non si distinguono. Qui l'unica cosa che conta è il
            VERSO: questi messaggi partono da te. */}
        {turn.steer?.handedOver ? (
          // «On the server» only once the server has said so.
          <p data-testid={turn.steer.id ? 'queued-handed-over' : 'queued-unconfirmed'} className="mt-0.5 text-right text-mini text-app-text-muted">{t(turn.steer.id ? 'chat.queue.handedOver' : 'chat.queue.unconfirmed')}</p>
        ) : turn.steer ? (
          <p data-testid="queued-steered" className="mt-0.5 flex flex-wrap items-center justify-end gap-x-3 text-mini text-app-text-muted">
            <span>{t(turn.steer.notStarted ? 'chat.queue.steeredNotStarted' : 'chat.queue.steered')}</span>
            {onInterrupt && (
              <PressArea data-testid="queue-interrupt-steered" onClick={onInterrupt} className="coarse:min-h-11 font-medium text-primary hover:text-primary-hover">
                {t('chat.queue.interruptSend')}
              </PressArea>
            )}
          </p>
        ) : (
          <p data-testid="queued-waiting" className="mt-0.5 text-right text-mini text-app-text-muted">{t(sayCommandWaits ? 'chat.queue.commandWaits' : 'chat.queue.waiting')}</p>
        )}
      </div>
    </div>
  );
}

/**
 * The field a waiting line turns into. A hidden copy of the text shares its
 * grid cell and gives it both sizes, so the bubble keeps its width and a long
 * line is corrected whole, with no scroller inside a bubble inside a scroller.
 * The draft is its own: a queue updated from another window does not take away
 * what is being written.
 */
function QueuedField({ draftKey, initial, onCommit, onCancel }: { draftKey: string; initial: string; onCommit: (text: string) => void; onCancel: () => void }) {
  const [draft, setDraft, clearDraft, queuedConflict] = useTextDraft(draftKey, initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  /** Esc unmounts the field, and the blur that follows must not save it. */
  const closed = useRef(false);

  useEffect(() => {
    // The caret at the end: the end is corrected far more often than the start.
    const ta = ref.current;
    ta?.focus();
    ta?.setSelectionRange(ta.value.length, ta.value.length);
  }, []);

  const close = (save: boolean) => {
    if (closed.current) return;
    closed.current = true;
    // Changed meanwhile and not chosen: close, keep the draft, write nothing.
    if (save && queuedConflict) { onCancel(); return; }
    if (save) onCommit(draft.trim()); else onCancel();
    clearDraft();
  };

  return (
    <span className="grid min-w-32">
      <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-pre-wrap break-words">{`${draft}\u200b`}</span>
      <DraftConflict conflict={queuedConflict} />
      <textarea
        ref={ref}
        data-testid="queued-bubble-input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => close(true)}
        onKeyDown={(e) => {
          // `Invio` salva, `Shift+Invio` va a capo: la stessa grammatica del
          // composer in cui questa riga è stata scritta.
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); close(true); }
          else if (e.key === 'Escape') { e.preventDefault(); close(false); }
        }}
        rows={1}
        className="col-start-1 row-start-1 w-full resize-none overflow-hidden bg-transparent leading-[inherit] text-app-text"
      />
    </span>
  );
}
