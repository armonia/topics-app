/**
 * The panel of actions: a question whose options are BUTTONS (`actions: true`).
 *
 * The saving-phase hold (`server/services/saving-hold.ts`) writes it into the
 * chat. It is the app speaking, not an agent asking: no tool name, no «the agent
 * waits» label, no radio, no «Other» box, no send button. The first option is
 * the primary action, the second the quiet one, and a click answers at once
 * through the same funnel as the form (`ToolInputForm`).
 */
import { useRef, useState, type CSSProperties, type RefObject } from 'react';
import { CirclePause } from 'lucide-react';
import { actionsAnswer } from '../../../../shared/plan-decision';
import { useAnswerKeys } from '../../hooks/useAnswerKeys';
import { useT } from '../../hooks/useT';
import { isConsentClass } from '../../lib/answerKeys';
import { chatApi } from '../../lib/api';
import { ARIA_MOD_ENTER } from '../../lib/shortcutLabel';
import type { AskUserQuestionItem, ToolCall, ToolUserResponse } from '../../types';
import { Button } from '../../ui/primitives/Button';
import { Spinner } from '../Shared/Spinner';
import { OptionEnter, OptionNumber } from './AnswerHints';
import { readRecommendation } from './questionAnswers';

/**
 * Side by side when the panel itself is wide enough for both labels (the
 * columns follow the panel, not the screen), stacked and finger-sized otherwise. The description sits
 * under its own button, so each choice reads as one block.
 */
export function ActionsPanel({
  item, toolCallId, onSubmit,
}: {
  item: AskUserQuestionItem;
  toolCallId: string;
  /** Rejects with the reason when the answer did not go: the panel shows it and stays pressable. */
  onSubmit: (response: ToolUserResponse) => Promise<void>;
}) {
  const tr = useT();
  const [pressed, setPressed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const choose = (label: string) => {
    if (pressed) return;
    setError(null);
    setPressed(label);
    onSubmit(actionsAnswer(item.question, label)).catch((err: unknown) => {
      setError(err instanceof Error && err.message ? err.message : tr('ask.submitFailed'));
      setPressed(null);
    });
  };
  const rootRef = useRef<HTMLDivElement>(null);
  const consent = isConsentClass(item.class);
  const recommended = item.options.findIndex((o) => readRecommendation(o).isRecommended);
  const at = useAnswerKeys(rootRef, {
    id: toolCallId,
    recommended: recommended < 0 ? null : recommended,
    consent,
    leaves: true,
    busy: pressed !== null,
    blocking: true,
    onPick: (i) => choose(item.options[i]!.label),
  });
  return (
    <div
      ref={rootRef}
      className="outline-none flex flex-col gap-2.5 min-w-0 max-w-full bg-app-hover/30 border border-amber-500/25 rounded-md px-3 py-2.5 mt-1.5"
      data-testid={`tool-input-form-${toolCallId}`}
      data-variant="actions"
      role="group"
      aria-label={item.header}
    >
      <div className="flex items-center gap-1.5 text-mini font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
        <CirclePause size={12} aria-hidden="true" />
        <span>{item.header}</span>
      </div>
      <div className="text-prose leading-snug font-medium text-app-text" data-testid="ask-actions-question">
        {item.question}
      </div>
      <div className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
        {item.options.map((opt, i) => (
          <div key={`${toolCallId}-a-${i}`} className="flex min-w-0 flex-col gap-1" data-testid={`ask-action-${i}`}>
            <Button
              variant={i === 0 ? 'primary' : 'secondary'}
              size="lg"
              className="w-full min-h-11 sm:min-h-9"
              answerAt={i}
              keyShortcuts={consent ? ARIA_MOD_ENTER : String(i + 1)}
              onClick={pressed ? false : () => choose(opt.label)}
              trailing={<OptionEnter on={at === i} consent={consent} fill={i === 0 && !pressed} />}
            >
              <OptionNumber at={i} on={at === i} fill={i === 0 && !pressed} />
              {pressed === opt.label && <Spinner size={11} box={13} tone="current" />}
              {pressed === opt.label ? tr('ask.sending') : opt.label}
            </Button>
            {opt.description && (
              <div className="text-mini leading-snug text-app-text-muted">{opt.description}</div>
            )}
          </div>
        ))}
      </div>
      {error && (
        <div className="text-compact text-red-500 bg-red-500/5 rounded px-2 py-1">{error}</div>
      )}
    </div>
  );
}

/**
 * The chat row of such a call: the panel alone while it waits, one quiet line
 * once answered («Fase risparmio · Procedi»). Never the technical tool line.
 */
export function ActionsPanelRow({
  rowRef, style, toolCall, status, sessionKey, recapFallback,
}: {
  rowRef: RefObject<HTMLDivElement | null>;
  style: CSSProperties;
  toolCall: ToolCall;
  status: ToolCall['status'];
  sessionKey?: string;
  /** What to say when no answer was given and the panel ended (cancelled, superseded). */
  recapFallback: string | null;
}) {
  const tr = useT();
  const schema = toolCall.userInputSchema;
  const item = schema?.kind === 'questions' ? schema.questions[0] : undefined;
  const waiting = status === 'waiting_for_input';
  const answer = toolCall.userResponse && !waiting ? toolCall.userResponse : null;
  const chosen = answer?.kind === 'questions'
    ? (item && answer.answers[item.question]) || Object.values(answer.answers)[0]
    : undefined;
  const text = chosen || recapFallback;
  return (
    <div
      ref={rowRef}
      style={style}
      data-testid={`tool-call-row-${toolCall.id}`}
      data-status={status}
      data-variant="actions"
      className="text-compact"
    >
      {waiting && item && sessionKey ? (
        <ActionsPanel
          item={item}
          toolCallId={toolCall.id}
          onSubmit={async (response) => { await chatApi.toolResponse(sessionKey, toolCall.id, response); }}
        />
      ) : waiting ? (
        <div className="text-mini text-amber-600 bg-amber-500/10 rounded px-2 py-1">
          {tr('chat.tool.noSessionContext')}
        </div>
      ) : (
        <div data-testid={`actions-recap-${toolCall.id}`} className="py-1 text-mini text-app-text-muted">
          <span className="uppercase tracking-wide">{item?.header}</span>
          {text ? <> · <span className="text-app-text">{text}</span></> : null}
        </div>
      )}
    </div>
  );
}
