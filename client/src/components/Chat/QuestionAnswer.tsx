/**
 * The answer given to an agent's question, as it stays in the thread.
 *
 * Two forms, for two readings. Closed (`QuestionAnswerRecap`) is one line per
 * question, "question -> choice", under the tool header and OUTSIDE the
 * collapsible body: whoever scrolls the chat sees what was picked without
 * opening anything, as the CLI prints it under the call. Open
 * (`QuestionAnswerCard`) is the whole question with every option offered, the
 * pick ticked and the rest dimmed: the trace you reread to see what the choice
 * was made from.
 */
import type { ReactNode } from 'react';
import { ArrowRight, Check, CornerDownRight } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { OpenQuestionPart } from '../../../../shared/open-questions';
import type { ToolUserResponse, UserInputSchema } from '../../types';
import {
  readAnsweredQuestions,
  readElicitationAnswer,
  type AnswerPart,
  type AskedQuestion,
  type ElicitationAnswer,
  type ElicitationValue,
} from './questionAnswers';

type Translate = ReturnType<typeof useT>;

/** The value as it reads: picks separated by commas, free text in quotes. */
function answerText(parts: readonly AnswerPart[], tr: Translate): string {
  return parts.map((p) => (p.free ? tr('chat.question.answer.freeText', { text: p.text }) : p.text)).join(', ');
}

/** A field of an elicitation form as it reads: yes/no in the reader's language, a list with commas. */
function fieldText(value: ElicitationValue, tr: Translate): string {
  const one = (v: string | number | boolean) => (typeof v === 'boolean' ? tr(v ? 'chat.question.answer.yes' : 'chat.question.answer.no') : String(v));
  return Array.isArray(value) ? value.map(one).join(', ') : one(value);
}

/** The elicitation answer, field by field; null for any other kind. */
function elicitationOf(response: ToolUserResponse, schema: UserInputSchema | undefined): ElicitationAnswer | null {
  if (response.kind !== 'elicitation') return null;
  const form = schema?.kind === 'elicitation' ? schema : undefined;
  return readElicitationAnswer(form?.requestedSchema, form?.message, response.value);
}

/** The free text of a raw answer, in quotes; null when there is none. */
function rawAnswer(response: ToolUserResponse, tr: Translate): string | null {
  if (response.kind !== 'raw' || !response.text.trim()) return null;
  return tr('chat.question.answer.freeText', { text: response.text.trim() });
}

/**
 * One question and its answer. The ANSWER IS NEVER CUT: it is what the person
 * picked or wrote, and on a 320 px pane `truncate` left «the copy ch…» with no
 * way to read the rest on touch, where `title` does not exist. The value wraps
 * instead. The question gives way, and when the value does not fit beside it,
 * the value goes under it at full width.
 *
 * Two readings of the question: under a tool row it is one line with an
 * ellipsis, because opening the row shows the rest; in a message (`inMessage`)
 * there is nothing to open, so it takes two lines and a click shows it whole.
 */
export function RecapLine({ question, answer, testId, inMessage = false }: {
  question?: string;
  /** The text, or the control that edits it while the message waits. */
  answer: ReactNode;
  testId: string;
  inMessage?: boolean;
}) {
  const tr = useT();
  // A question can span lines (context under its title): the closed row needs
  // only the first.
  const shown = inMessage ? question : question?.split('\n')[0];
  return (
    <div data-testid={testId} className="flex items-start gap-1.5 min-w-0 leading-snug">
      <CornerDownRight size={11} className="mt-0.75 flex-shrink-0 text-app-text-muted" aria-hidden="true" />
      {/* The arrow says «beside», so it shows only when the answer is. Each
          part keeps the arrow's room on its left and the row starts that much
          further left, outside the clip: a part that opens a line has its room,
          and its arrow, cut off. */}
      <div className="min-w-0 flex-1 overflow-x-clip">
        <div className={`flex flex-wrap items-baseline ${shown ? '-ml-5.75' : ''}`}>
          {shown && (
            <div className="min-w-0 max-w-full pl-5.75 text-app-text-muted">
              {/* `!`: index.css has its own `.line-clamp-2` outside the layers, which wins otherwise. */}
              {inMessage ? (
                <details data-testid="question-answer-question" className="group/question">
                  <summary title={question} className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                    <span className="line-clamp-2 break-words group-open/question:line-clamp-none! group-open/question:whitespace-pre-wrap">{shown}</span>
                  </summary>
                </details>
              ) : (
                <span data-testid="question-answer-question" className="block truncate" title={question}>{shown}</span>
              )}
            </div>
          )}
          <span className="sr-only">{tr('chat.question.answer.srLabel')}</span>
          <div className={`relative min-w-0 max-w-full ${shown ? 'pl-5.75' : ''}`}>
            {shown && <ArrowRight size={11} data-testid="question-answer-arrow" className="absolute left-1.5 top-0.75 text-app-text-muted" aria-hidden="true" />}
            <span data-testid="question-answer-value" className="block whitespace-pre-wrap break-words font-medium text-app-text">
              {answer}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * The text of a message of the person, the same in every state: waiting, being
 * sent, stored. The answers to open questions it carries are drawn as such and
 * `renderText` draws the rest. Callers use it only when
 * there is an answer in the message (`carriesAnswer`).
 */
export function MessageWithAnswers({ parts, renderText, renderAnswer }: {
  parts: readonly OpenQuestionPart[];
  renderText: (text: string, index: number) => ReactNode;
  renderAnswer?: (answer: string, index: number) => ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      {parts.map((p, i) => (p.kind === 'answer'
        ? <RecapLine key={i} inMessage testId="open-question-answer-line" question={p.question} answer={renderAnswer ? renderAnswer(p.answer, i) : p.answer} />
        : <div key={i}>{renderText(p.text, i)}</div>))}
    </div>
  );
}

/**
 * Closed: one line per question, "question -> choice".
 *
 * A single question that the tool header already prints (`AskUserQuestion`
 * shows its first question there) is not written again: on a narrow pane the
 * same text twice took the room the answer needed. The line then says the
 * choice alone, under the question it answers.
 */
export function QuestionAnswerRecap({ toolCallId, asked, response, schema, headerQuestion }: {
  toolCallId: string;
  asked: readonly AskedQuestion[];
  response: ToolUserResponse;
  schema?: UserInputSchema;
  /** The question the row header already shows, if it shows one. */
  headerQuestion?: string;
}) {
  const tr = useT();
  const raw = rawAnswer(response, tr);
  const form = elicitationOf(response, schema);
  const answered = response.kind === 'questions'
    ? readAnsweredQuestions(asked, response.answers).filter((q) => q.parts.length > 0)
    : [];
  const saidInHeader = answered.length === 1 && !!headerQuestion && answered[0]!.question === headerQuestion;
  const lines = [
    ...answered.map((q) => ({ question: saidInHeader ? undefined : q.question, answer: answerText(q.parts, tr) })),
    ...(form?.fields ?? []).map((f) => ({ question: f.label, answer: fieldText(f.value, tr) })),
    ...(raw ? [{ question: undefined, answer: raw }] : []),
  ];
  if (lines.length === 0) return null;
  return (
    <div data-testid={`question-answer-${toolCallId}`} className="ml-5 mb-1 space-y-0.5 text-mini">
      {lines.map((l, i) => (
        <RecapLine key={`${toolCallId}-a-${i}`} testId="question-answer-line" question={l.question} answer={l.answer} />
      ))}
    </div>
  );
}

/** Open: each question with the options offered, the pick ticked. */
export function QuestionAnswerCard({ toolCallId, asked, response, schema }: {
  toolCallId: string;
  asked: readonly AskedQuestion[];
  response: ToolUserResponse;
  schema?: UserInputSchema;
}) {
  const tr = useT();
  const raw = rawAnswer(response, tr);
  const form = elicitationOf(response, schema);
  const questions = response.kind === 'questions' ? readAnsweredQuestions(asked, response.answers) : [];
  if (questions.length === 0 && !raw && !form?.fields.length) return null;
  return (
    <div data-testid={`question-answer-card-${toolCallId}`} className="mt-1.5 space-y-2">
      {questions.map((q, i) => {
        const free = q.parts.filter((p) => p.free);
        return (
          <div key={`${toolCallId}-q-${i}`} className="space-y-1">
            {q.header && <div className="text-mini uppercase tracking-wide text-app-text-muted">{q.header}</div>}
            <div className="text-mini text-app-text whitespace-pre-wrap break-words">{q.question}</div>
            <ul className="space-y-0.5">
              {q.options.map((o, j) => (
                <li
                  key={`${toolCallId}-q-${i}-o-${j}`}
                  data-testid="question-answer-option"
                  data-chosen={o.chosen ? 'true' : undefined}
                  className={`flex items-start gap-1.5 text-mini ${o.chosen ? 'font-medium text-app-text' : 'text-app-text-muted'}`}
                >
                  {/* The tick's slot is always there, or the options not picked
                      would start from a different column than the picked one. */}
                  {o.chosen
                    ? <Check size={12} className="mt-0.5 flex-shrink-0 text-primary" aria-label={tr('chat.question.answer.chosen')} />
                    : <span className="w-3 flex-shrink-0" aria-hidden="true" />}
                  <span className="min-w-0 break-words">{o.label}</span>
                </li>
              ))}
              {free.map((p, j) => (
                <li
                  key={`${toolCallId}-q-${i}-f-${j}`}
                  data-testid="question-answer-option"
                  data-chosen="true"
                  className="flex items-start gap-1.5 text-mini font-medium text-app-text"
                >
                  <Check size={12} className="mt-0.5 flex-shrink-0 text-primary" aria-label={tr('chat.question.answer.chosen')} />
                  <span className="min-w-0 break-words">
                    <span className="font-normal text-app-text-muted">{tr('ask.other')}: </span>
                    {tr('chat.question.answer.freeText', { text: p.text })}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {/* An MCP form: what it asked, then each field as the person filled it,
          named as the form named it. Never the JSON on the wire. */}
      {form && form.fields.length > 0 && (
        <div className="space-y-1">
          {form.message && <div className="text-mini text-app-text whitespace-pre-wrap break-words">{form.message}</div>}
          <ul className="space-y-0.5">
            {form.fields.map((f, j) => (
              <li
                key={`${toolCallId}-f-${j}`}
                data-testid="question-answer-field"
                className="flex items-start gap-1.5 text-mini font-medium text-app-text"
              >
                <Check size={12} className="mt-0.5 flex-shrink-0 text-primary" aria-hidden="true" />
                <span className="min-w-0 whitespace-pre-wrap break-words">
                  {f.label && <span className="font-normal text-app-text-muted">{f.label}: </span>}
                  {fieldText(f.value, tr)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {raw && (
        <div className="flex items-start gap-1.5 text-mini font-medium text-app-text">
          <Check size={12} className="mt-0.5 flex-shrink-0 text-primary" aria-label={tr('chat.question.answer.chosen')} />
          <span className="min-w-0 whitespace-pre-wrap break-words">{raw}</span>
        </div>
      )}
    </div>
  );
}
