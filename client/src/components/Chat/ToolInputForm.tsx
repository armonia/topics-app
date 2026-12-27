import { useEffect, useMemo, useRef, useState } from 'react';
import { usePaneRoom } from '../../hooks/usePaneRoom';
import { useAnswerKeys } from '../../hooks/useAnswerKeys';
import { useT } from '../../hooks/useT';
import { isConsentClass } from '../../lib/answerKeys';
import { ARIA_MOD_ENTER, MOD_ENTER } from '../../lib/shortcutLabel';
import { ButtonKey } from '../../ui/primitives/Chip';
import { OptionEnter, OptionNumber } from './AnswerHints';
import { clearAskDraft, readAskDraft, writeAskDraft } from './askDraft';
import { readRecommendation } from './questionAnswers';
import { HelpCircle, Send, ChevronRight, ArrowRight } from 'lucide-react';
import type { ToolUserResponse, UserInputSchema, AskUserQuestionItem } from '../../types';
import { isActionsPanel, isPlanApprovalSchema, PLAN_EDIT_KEY } from '../../../../shared/plan-decision';
import { Select } from '../Shared/Select';
import { OptionImage, QuestionImages } from './AskImages';
import { AskClassChip } from './AskClassChip';
import { PHOTO_ROW, optionsInRow } from './askPhotoLayout';
import { questionImageRefs } from '../../../../shared/ask-images';
import { Spinner } from '../Shared/Spinner';
import { ActionsPanel } from './ActionsPanel';
import { AskApprovedCards } from './AskApprovedCards';
import { AskEnabledJobs } from './AskEnabledJobs';

/** Extract a human-readable message from a rejected submit. `onSubmit`
 *  rejects with `{ status, message }` on HTTP errors, but a thrown Error or
 *  anything else is possible — pull a `message` string when present. */
function errorMessage(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'message' in err) {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return undefined;
}

interface Props {
  /** Drawn inside the questions deck: the deck card already says who waits and frames the form. */
  inDeck?: boolean;
  /** The structured request the provider made. Shape is one of three
   *  flavours; the form renders accordingly. */
  schema: UserInputSchema;
  /** Submit handler. Resolved when the server confirms (200), rejected
   *  with `{ status, message }` on any 4xx/5xx so the form can keep
   *  state and surface the message inline. */
  onSubmit: (response: ToolUserResponse) => Promise<void>;
  /** Optional toolCallId for keying — only used to scope DOM ids so two
   *  parallel forms in split panes don't collide on `radio` names. */
  toolCallId: string;
  /**
   * The plan as the model proposed it, on a plan approval panel.
   *
   * Present only there, and only once the row holds the WHOLE text: the
   * history payload ships long strings cut to their head, so seeding the box
   * from a trimmed copy would offer a truncated plan for approval.
   */
  planText?: string;
  /**
   * The chat that asked: the cards an option approves (`approve_task_ids`) are read for it and
   * listed under the option. Without it the ids are not resolved and nothing is listed.
   */
  sessionKey?: string;
}

/**
 * Inline form rendered inside `<ToolCallRow>` when the tool has
 * `status: 'waiting_for_input'`. Replaces the spinner with whichever
 * input shape the provider asked for (radio questions, JSON-Schema
 * elicitation, or a free-text fallback). On submit it POSTs to
 * `/api/chat/tool-response`; the WS broadcast that follows updates
 * `ToolCall.userResponse` so re-renders show the collapsed summary
 * instead of the form.
 *
 * Deliberately minimal: the form is one of the most visible UI
 * surfaces in the app and the failure mode (user can't answer the
 * agent) is severe, so every branch is straightforward and tested
 * separately.
 */
export function ToolInputForm({ schema, onSubmit, toolCallId, planText, sessionKey, inDeck }: Props) {
  const tr = useT();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * Un solo imbuto per l'invio, così la bozza si cancella in UN posto: quando la
   * risposta è partita davvero. Se l'invio fallisce la bozza resta — è
   * esattamente il momento in cui serve di più.
   */
  const submitAndForget = async (payload: Parameters<typeof onSubmit>[0]) => {
    setError(null);
    setSubmitting(true);
    try {
      await onSubmit(payload);
      clearAskDraft(toolCallId);
    } catch (err: unknown) {
      setError(errorMessage(err) || tr('ask.submitFailed'));
      setSubmitting(false);
    }
  };

  // --- Branch 0: panel of actions (saving-phase hold) ---
  // One question, its options are buttons: a click answers. None of the forms'
  // scaffolding below (no radios, no "Other", no send button, no draft); the
  // panel keeps its own pressed state and inline error.
  if (isActionsPanel(schema) && schema.kind === 'questions') {
    return (
      <ActionsPanel
        item={schema.questions[0]!}
        toolCallId={toolCallId}
        onSubmit={onSubmit}
      />
    );
  }

  // --- Branch 1: questions (Claude SDK AskUserQuestion) ---
  if (schema.kind === 'questions') {
    return (
      <QuestionsForm
        questions={schema.questions}
        toolCallId={toolCallId}
        sessionKey={sessionKey}
        planText={planText}
        inDeck={inDeck}
        submitting={submitting}
        error={error}
        onSubmit={(response) => submitAndForget(response)}
      />
    );
  }

  // --- Branch 2: elicitation (MCP) ---
  // Subset JSON Schema. We support type=string|number|boolean|enum on
  // the top-level `object.properties`. Anything richer falls through to
  // the raw textarea fallback so the user can always answer.
  if (schema.kind === 'elicitation') {
    return (
      <ElicitationForm
        requestedSchema={schema.requestedSchema}
        message={schema.message}
        toolCallId={toolCallId}
        submitting={submitting}
        error={error}
        onSubmit={(value) => submitAndForget({ kind: 'elicitation', value, submittedAt: '' })}
      />
    );
  }

  // --- Branch 3: raw fallback ---
  return (
    <RawForm
      toolCallId={toolCallId}
      submitting={submitting}
      error={error}
      onSubmit={(text) => submitAndForget({ kind: 'raw', text, submittedAt: '' })}
    />
  );
}

// --- Subcomponents -------------------------------------------------------

/**
 * Il valore della scelta libera SUL FILO. Resta in inglese: è il sentinella che
 * `resolveAnswerFor` sostituisce col testo scritto, e lo stesso contratto che
 * la SDK usa. Quello che si legge a schermo è un'altra cosa — vedi
 * `OTHER_LABEL_KEY`.
 */
const OTHER = 'Other';
/** What it is called for whoever reads it: a key, so it follows the choice. */
const OTHER_LABEL_KEY = 'ask.other';

// Recognising the recommended option lives in `questionAnswers.ts`: the answer
// already given needs the same clean label.

function QuestionsForm({
  questions, toolCallId, submitting, error, onSubmit, planText, sessionKey, inDeck,
}: {
  inDeck?: boolean;
  questions: AskUserQuestionItem[];
  toolCallId: string;
  sessionKey?: string;
  submitting: boolean;
  error: string | null;
  onSubmit: (response: ToolUserResponse) => Promise<void>;
  planText?: string;
}) {
  const tr = useT();
  // Selected option labels per question (keyed by question text). "Other" is a
  // sentinel entry resolved to `otherText`. A single-select question holds at
  // most one label; a `multiSelect` one holds any number — the wire format
  // stays `Record<string,string>`, so multiple picks are joined with ", ".
  // Stato iniziale dalla BOZZA salvata: un ⌘R (o l'app che riparte) non deve
  // buttare via una risposta a metà mentre l'agente è ancora fermo su quella
  // stessa domanda. Vedi askDraft.ts.
  const saved = useMemo(() => readAskDraft(toolCallId), [toolCallId]);
  const [selections, setSelections] = useState<Record<string, string[]>>(() => saved?.selections ?? {});
  const [otherText, setOtherText] = useState<Record<string, string>>(() => saved?.otherText ?? {});
  // UNA domanda alla volta, come la fa la CLI.
  //
  // Prima uscivano tutte insieme in un blocco solo: tre domande con tre righe
  // di opzioni ciascuna sono un muro, e chi legge deve tenere a mente le prime
  // due mentre risponde alla terza. A step ognuna ha la sua schermata, si può
  // tornare indietro a cambiare idea, e l'invio parte una volta sola alla fine
  // — la risposta al tool è un oggetto solo, quindi il passo non cambia niente
  // sul filo. Con una domanda sola non compare nessuna impalcatura: resta
  // esattamente il pannello di prima.
  const [step, setStep] = useState(() => saved?.step ?? 0);
  /**
   * The plan, editable in place.
   *
   * A plan gets refused over two wrong lines, and refusing throws away the
   * other forty with them. Here those two lines get fixed and approving sends
   * the corrected text (`PLAN_EDIT_KEY`). This is not an ANSWER: the decision
   * stays the two buttons, which is why a plan carries no free-text option
   * at all (see the note further down).
   */
  const planPanel = planText !== undefined && isPlanApprovalSchema({ kind: 'questions', questions });
  const [editedPlan, setEditedPlan] = useState(() => saved?.planText ?? planText ?? '');
  // Only a plan that DIFFERS is a draft. Writing it at mount would persist a
  // copy nobody touched, and on a row whose text is still the trimmed head it
  // would persist a TRUNCATED plan that approving would then send.
  const planDraft = planPanel && editedPlan !== planText ? editedPlan : undefined;
  // Si riscrive a ogni tocco: sono pochi byte in localStorage, e l'alternativa
  // (salvare "ogni tanto") perde esattamente l'ultima cosa che hai scritto.
  useEffect(() => {
    writeAskDraft(toolCallId, { selections, otherText, step, planText: planDraft });
  }, [toolCallId, selections, otherText, step, planDraft]);
  const stepped = questions.length > 1;
  const current = questions[Math.min(step, questions.length - 1)]!;
  const isLast = step >= questions.length - 1;

  const picked = (qKey: string, label: string) => (selections[qKey] || []).includes(label);

  function toggle(q: AskUserQuestionItem, label: string) {
    const qKey = q.question;
    setSelections((prev) => {
      const cur = prev[qKey] || [];
      if (q.multiSelect) {
        return { ...prev, [qKey]: cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label] };
      }
      return { ...prev, [qKey]: [label] }; // single-select: replace
    });
    // Scegliere È il passo avanti: su una domanda a scelta singola, cliccare
    // l'opzione e poi cercare il tasto «Avanti» è un gesto in più che non
    // decide niente. Non vale per la scelta multipla (stai ancora scegliendo),
    // per «Altro» (stai per scrivere) né per l'ULTIMA domanda: lì il passo
    // sarebbe l'invio, e un invio per sbaglio non si annulla.
    if (!q.multiSelect && label !== OTHER && q.question === current.question && !isLast) {
      setStep((s) => Math.min(s + 1, questions.length - 1));
    }
  }

  /**
   * Il testo libero seleziona «Altro» da sé: la casella è sempre aperta, e
   * chiedere di spuntare il pallino PRIMA di poter scrivere era un passaggio a
   * vuoto. Se lo si svuota, la scelta si annulla — altrimenti resterebbe una
   * risposta vuota che il tasto d'invio accetta.
   */
  function writeOther(q: AskUserQuestionItem, text: string) {
    const qKey = q.question;
    setOtherText((prev) => ({ ...prev, [qKey]: text }));
    setSelections((prev) => {
      const cur = prev[qKey] || [];
      if (text.trim().length === 0) return { ...prev, [qKey]: cur.filter((l) => l !== OTHER) };
      if (q.multiSelect) return cur.includes(OTHER) ? prev : { ...prev, [qKey]: [...cur, OTHER] };
      return { ...prev, [qKey]: [OTHER] };
    });
  }

  const formRef = useRef<HTMLFormElement>(null);
  const room = usePaneRoom(formRef);

  const answered = (q: AskUserQuestionItem, chosen = selections) => {
    const cur = chosen[q.question] || [];
    if (cur.length === 0) return false;
    if (cur.includes(OTHER) && (otherText[q.question] || '').trim().length === 0) return false;
    return true;
  };
  /** Goes on, or sends at the last step. `chosen` is the option given in this same gesture. */
  function advance(chosen = selections) {
    if (submitting) return;
    if (!isLast) {
      if (answered(current, chosen)) setStep((s) => Math.min(s + 1, questions.length - 1));
      return;
    }
    if (!questions.every((q) => answered(q, chosen))) return;
    const resolved: Record<string, string> = {};
    for (const q of questions) resolved[q.question] = resolveAnswerFor(q, chosen);
    // The correction rides in `metadata`, never in `answers`: the row
    // reprints every answer verbatim in its one-line recap.
    void onSubmit({
      kind: 'questions',
      answers: resolved,
      ...(planDraft ? { metadata: { [PLAN_EDIT_KEY]: planDraft } } : {}),
      submittedAt: '',
    });
  }

  const allAnswered = questions.every((q) => answered(q));
  const canAdvance = answered(current);

  function resolveAnswerFor(q: AskUserQuestionItem, chosen = selections): string {
    const cur = chosen[q.question] || [];
    return cur
      .map((l) => (l === OTHER ? (otherText[q.question] || '').trim() : l))
      .filter(Boolean)
      .join(', ');
  }

  // The last step sends every answer: it is a consent when any of them is.
  const consent = isPlanApprovalSchema({ kind: 'questions', questions }) || (isLast ? questions : [current]).some((q) => isConsentClass(q.class));
  const marked = selections[current.question] ?? [];
  const markedAt = marked[0] === OTHER ? current.options.length : current.options.findIndex((o) => o.label === marked[0]);
  const recommended = current.options.findIndex((o) => readRecommendation(o).isRecommended);
  const at = useAnswerKeys(formRef, {
    id: `${toolCallId}:${step}`,
    recommended: recommended < 0 ? null : recommended,
    picked: current.multiSelect || markedAt < 0 ? null : markedAt,
    multi: current.multiSelect,
    consent,
    canSend: isLast ? allAnswered : canAdvance,
    busy: submitting,
    blocking: true,
    onPick: (i) => toggle(current, current.options[i]!.label),
    onAnswer: (i) => {
      const chosen = { ...selections, [current.question]: [current.options[i]!.label] };
      setSelections(chosen);
      advance(chosen);
    },
    onSend: () => advance(),
  });

  /* «Altro» — sempre disponibile, come vuole il contratto della SDK,
                e con la casella SEMPRE APERTA: la risposta che le opzioni non
                prevedono è quella che costa di più da dare, e farla precedere
                da un pallino da spuntare è un ostacolo messo proprio lì.
                Scrivere seleziona; svuotare annulla.

                L'ECCEZIONE è la scelta su un piano. Lì dall'altra parte non c'è
                nessun modello che legga la prosa: la risposta la interpretiamo
                noi confrontandola con due etichette esatte
                (`shared/plan-decision.ts`), quindi qualunque cosa scrivessi che
                non sia «Approva ed esegui» varrebbe RIFIUTO — e il testo
                scritto sparirebbe senza che nessuno lo legga. È la stessa
                ragione per cui il composer non accetta prosa su questa domanda
                (`answerFromText`): qui la si prende premendo.

     In the deck it sits UNDER the scrolling list, never over it: no option
     is covered, and on a narrow screen it stays within reach. */
  function otherAnswer(q: AskUserQuestionItem) {
    if (isPlanApprovalSchema({ kind: 'questions', questions: [q] })) return null;
    const qIdx = questions.indexOf(q);
    const inputType = q.multiSelect ? 'checkbox' : 'radio';
    return (
      <div data-testid="ask-other" data-answer-field="" key={`${toolCallId}-q-${qIdx}-other`} className="shrink-0">
      <label className="flex min-w-0 break-words [overflow-wrap:anywhere] items-center gap-2 text-body-lg cursor-pointer hover:bg-app-hover rounded px-1.5 py-1">
        <input
          type={inputType}
          name={q.multiSelect ? undefined : `${toolCallId}-q-${qIdx}`}
          value={OTHER}
          checked={picked(q.question, OTHER)}
          onChange={() => toggle(q, OTHER)}
          disabled={submitting}
        />
        <OptionNumber at={q.options.length} on={at === q.options.length} />
        <div className="flex flex-1 min-w-0 items-center gap-2">
          <div className="text-app-text">{tr(OTHER_LABEL_KEY)}</div>
          <textarea
            value={otherText[q.question] || ''}
            onChange={(e) => writeOther(q, e.target.value)}
            disabled={submitting}
            rows={1}
            placeholder={tr('ask.answerPlaceholder')}
            data-testid={`ask-other-input-${qIdx}`}
            className="min-w-0 flex-1 [field-sizing:content] max-h-[6lh] text-prose bg-surface border border-app-border rounded px-2 py-1.5 resize-none"
          />
        </div>
      </label>
      </div>
    );
  }

  return (
    <form
      ref={formRef}
      style={inDeck ? { maxHeight: questionImageRefs(questions).length > 0 ? 'calc(var(--visible-h) * 0.65)' : 'min(26rem, calc(var(--visible-h) * 0.38))' } : room !== null ? { maxHeight: room } : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        advance();
      }}
      // A column with a cap: header and buttons stay put, the questions scroll
      // in the middle. The cap is the pane's room (`usePaneRoom`); outside a
      // pane, the fallback one.
      className={inDeck ? 'flex flex-col gap-3 outline-none min-h-0 min-w-0 max-w-full overflow-y-auto' : 'flex flex-col gap-3 outline-none max-h-[min(32rem,80dvh)] min-w-0 max-w-full bg-app-hover/30 border border-amber-500/25 rounded-md px-3 py-2.5 mt-1.5'}
      data-testid={`tool-input-form-${toolCallId}`}
    >
      {/* In the deck the card header already says the agent waits: one title, so only the step counter stays. */}
      {(!inDeck || stepped) && <div className="flex shrink-0 items-center gap-1.5 text-mini font-medium uppercase tracking-wide text-amber-600 dark:text-amber-400">
        {!inDeck && <HelpCircle size={12} />}
        {!inDeck && <span>{tr('tool.agentWaits')}</span>}
        {stepped && (
          <span className="ml-auto normal-case tracking-normal text-app-text-muted" data-testid="ask-step-progress">
            {step + 1} di {questions.length}
          </span>
        )}
      </div>}
      {/* In the deck the end of the list fades while options are hidden below (ASK-14). */}
      <div className={inDeck ? 'popover-more flex flex-col min-h-24 flex-1' : 'contents'}>
      {/* Keyed on the step: each question opens at the top of its list. */}
      <div key={step} data-testid="ask-form-body" className={`${inDeck ? 'min-h-24' : 'min-h-0'} flex-1 space-y-3 overflow-y-auto overscroll-contain -mx-1 px-1`}>
      {/* The plan, above the two choices: read it, correct it, approve it.
          Correcting is NOT answering: the decision stays the two buttons, and
          Enter in here breaks the line instead of approving. */}
      {planPanel && (
        <div className="space-y-1">
          <label
            htmlFor={`${toolCallId}-plan-edit`}
            className="block text-mini uppercase tracking-wide text-app-text-muted"
          >
            {tr('plan.edit.label')}
          </label>
          <textarea
            id={`${toolCallId}-plan-edit`}
            value={editedPlan}
            onChange={(e) => setEditedPlan(e.target.value)}
            disabled={submitting}
            rows={10}
            data-testid="plan-edit-input"
            className="w-full text-prose leading-snug bg-surface border border-app-border rounded px-2 py-1.5 resize-y font-mono"
          />
          <div className="text-mini text-app-text-muted">{tr('plan.edit.hint')}</div>
        </div>
      )}
      {/* Le risposte già date, in una riga: si vede cosa hai scelto senza
          tornare indietro, e tornare indietro resta possibile col tasto sotto. */}
      {stepped && step > 0 && (
        <div className="text-mini text-app-text-muted space-y-0.5" data-testid="ask-step-recap">
          {questions.slice(0, step).map((q, i) => (
            <div key={`${toolCallId}-recap-${i}`} className="truncate">
              <span className="uppercase tracking-wide">{q.header || `Domanda ${i + 1}`}</span>
              <ArrowRight className="mx-1.5 inline-block w-3 h-3 align-[-2px]" aria-hidden="true" />
              <span className="text-app-text">{resolveAnswerFor(q) || '-'}</span>
            </div>
          ))}
        </div>
      )}
      {(stepped ? [current] : questions).map((q) => {
        const qIdx = questions.indexOf(q);
        const inputType = q.multiSelect ? 'checkbox' : 'radio';
        return (
        <fieldset key={`${toolCallId}-q-${qIdx}`} className="space-y-1.5 min-w-0 max-w-full">
          {/* Type scale: the question and its options are the CHAT's content —
              something to read and act on — so they sit at the message body
              scale (question `title`, options `body-lg`, descriptions `prose`),
              not at the 10-11px log chrome the surrounding tool row uses. Only the eyebrow/header/hint stay
              small, because those are labels about the content, not content. */}
          <legend className="min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-title leading-snug font-semibold text-app-text">
            {/* Una domanda su più righe è una domanda più il suo CONTESTO: il
                permesso mette sotto al nome dello strumento gli argomenti con
                cui verrebbe eseguito. Renderizzate di fila collasserebbero in
                una riga sola, incollando il riassunto al nome. */}
            {q.question.split('\n')[0]}
            {q.header && (
              <span className="ml-2 text-mini uppercase tracking-wide text-app-text-muted">
                {q.header}
              </span>
            )}
            <AskClassChip askClass={q.class} className="ml-2 align-middle font-normal" />
            {q.multiSelect && (
              <span className="ml-2 text-mini normal-case tracking-normal text-app-text-muted">(scelta multipla)</span>
            )}
            {q.question.includes('\n') && (
              <div
                className="mt-1 font-mono text-compact font-normal leading-snug text-app-text-muted break-all"
                data-testid="ask-question-detail"
              >
                {q.question.slice(q.question.indexOf('\n') + 1)}
              </div>
            )}
          </legend>
          <QuestionImages question={q} />
          <div className="@container space-y-0.5">
            <div className={optionsInRow(q) ? PHOTO_ROW : 'space-y-0.5'}>
            {(() => {
              // Il consiglio è UNO: la prima opzione marcata vince, le altre
              // tornano opzioni normali. Tre «consigliato» non consigliano.
              let already = false;
              return q.options.map((opt, oIdx) => {
                const rec = readRecommendation(opt);
                const showRec = rec.isRecommended && !already;
                if (showRec) already = true;
                return (
              <div key={`${toolCallId}-q-${qIdx}-o-${oIdx}`} className={optionsInRow(q) ? 'shrink-0 @md:w-min @md:min-w-40' : undefined}>
              <label className={`flex min-w-0 break-words [overflow-wrap:anywhere] items-start gap-2 text-body-lg cursor-pointer hover:bg-app-hover rounded px-1.5 py-1 ${opt.image ? 'flex-wrap' : ''}`}>
                <input
                  type={inputType}
                  name={q.multiSelect ? undefined : `${toolCallId}-q-${qIdx}`}
                  value={opt.label}
                  checked={picked(q.question, opt.label)}
                  onChange={() => toggle(q, opt.label)}
                  disabled={submitting}
                  className="mt-0.75"
                  data-answer-option={oIdx}
                  aria-keyshortcuts={oIdx < 9 ? String(oIdx + 1) : undefined}
                />
                <span className="flex h-[1lh] items-center"><OptionNumber at={oIdx} on={at === oIdx} /></span>
                <div className="flex-1 min-w-0">
                  <div className="text-app-text flex items-center gap-1.5 flex-wrap">
                    <span className="min-w-0 max-w-full break-words [overflow-wrap:anywhere]">{rec.label}</span>
                    {showRec && (
                      <span
                        data-testid="ask-recommended"
                        title={tr('ask.recommended.hint')}
                        className="text-mini leading-none uppercase tracking-wide px-1.5 py-0.5 rounded bg-primary/12 text-primary"
                      >
                        {tr('ask.recommended')}
                      </span>
                    )}
                  </div>
                  {/* Wraps instead of truncating: the description is often the
                      only thing that distinguishes two options. */}
                  {opt.description && (
                    <div className="text-prose leading-snug text-app-text-muted break-words [overflow-wrap:anywhere]">{opt.description}</div>
                  )}
                </div>
                {!q.multiSelect && !consent && <span className="flex h-[1lh] items-center"><OptionEnter on={at === oIdx} consent={false} /></span>}
                {opt.image && <OptionImage question={q} image={opt.image} label={rec.label} />}
              </label>
              {sessionKey && opt.enable_job_ids && opt.enable_job_ids.length > 0 && (
                <div className="pl-7 pr-1.5 pb-1">
                  <AskEnabledJobs sessionKey={sessionKey} toolCallId={toolCallId} jobIds={opt.enable_job_ids} />
                </div>
              )}
              {/* Outside the label: following a card's link must not pick the option. */}
              {sessionKey && opt.approve_task_ids && opt.approve_task_ids.length > 0 && (
                <div className="pl-7 pr-1.5 pb-1">
                  <AskApprovedCards sessionKey={sessionKey} taskIds={opt.approve_task_ids} />
                </div>
              )}
              </div>
                );
              });
            })()}
            </div>
            {!inDeck && otherAnswer(q)}
          </div>
        </fieldset>
        );
      })}
      </div>
      </div>
      {inDeck && (stepped ? [current] : questions).map(otherAnswer)}
      {error && (
        <div className="shrink-0 text-compact text-red-500 bg-red-500/5 rounded px-2 py-1">{error}</div>
      )}
      <div className="flex shrink-0 justify-end items-center gap-2">
        {stepped && step > 0 && (
          <button
            type="button"
            onClick={() => setStep((s) => Math.max(0, s - 1))}
            disabled={submitting}
            data-testid="ask-step-back"
            className="px-3 py-1.5 text-prose font-medium rounded-md text-app-text-secondary hover:bg-app-hover disabled:opacity-40 transition-colors"
          >
            {tr('ask.back')}
          </button>
        )}
        <button
          type="submit"
          disabled={(isLast ? !allAnswered : !canAdvance) || submitting}
          data-testid={isLast ? 'ask-submit' : 'ask-step-next'}
          data-answer-send=""
          aria-keyshortcuts={ARIA_MOD_ENTER}
          className="flex items-center gap-1.5 px-3.5 py-1.5 text-prose font-medium rounded-md bg-primary text-white hover:bg-primary-hover disabled:bg-app-text-muted/30 disabled:text-app-text-muted disabled:cursor-not-allowed transition-colors"
        >
          {submitting ? <Spinner size={11} box={13} tone="current" /> : isLast ? <Send size={13} /> : <ChevronRight size={13} />}
          {submitting ? tr('ask.sending') : isLast ? tr('ask.send') : tr('ask.next')}
          <ButtonKey keys={MOD_ENTER} tone={(isLast ? allAnswered : canAdvance) && !submitting ? 'fill' : 'plain'} />
        </button>
      </div>
    </form>
  );
}

interface ElicitationProp {
  /** Subset JSON Schema with top-level object.properties. Anything we
   *  don't recognise falls through to a JSON textarea. */
  requestedSchema: unknown;
  message?: string;
  toolCallId: string;
  submitting: boolean;
  error: string | null;
  onSubmit: (value: unknown) => Promise<void>;
}

function ElicitationForm({ requestedSchema, message, toolCallId, submitting, error, onSubmit }: ElicitationProp) {
  const tr = useT();
  const fields = useMemo(() => parseElicitationFields(requestedSchema), [requestedSchema]);
  const savedElicit = useMemo(() => readAskDraft(toolCallId), [toolCallId]);
  const [values, setValues] = useState<Record<string, unknown>>(() => savedElicit?.values ?? {});
  const [jsonText, setJsonText] = useState(() => savedElicit?.jsonText ?? '');
  useEffect(() => { writeAskDraft(toolCallId, { values, jsonText }); }, [toolCallId, values, jsonText]);

  const allRequiredFilled = (fields ?? []).every((f) => {
    if (!f.required) return true;
    const v = values[f.name];
    if (f.type === 'boolean') return typeof v === 'boolean';
    return v !== undefined && v !== '' && v !== null;
  });

  const formRef = useRef<HTMLFormElement>(null);
  useAnswerKeys(formRef, { id: toolCallId, canSend: allRequiredFilled, busy: submitting, blocking: true, onSend: () => formRef.current?.requestSubmit() });

  // If we couldn't extract any fields, fall back to a raw JSON textarea —
  // the user can still answer, even if the form is less helpful.
  if (!fields) {
    return (
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          if (submitting) return;
          let parsed: unknown;
          try { parsed = jsonText ? JSON.parse(jsonText) : null; }
          catch { parsed = jsonText; /* fall back to raw string */ }
          onSubmit(parsed);
        }}
        className="space-y-2 outline-none bg-app-hover/30 border border-amber-500/25 rounded-md px-3 py-2.5 mt-1.5"
      >
        {message && <div className="text-prose leading-snug text-app-text">{message}</div>}
        <textarea
          value={jsonText}
          onChange={(e) => setJsonText(e.target.value)}
          disabled={submitting}
          rows={4}
          placeholder={tr('ask.jsonPlaceholder')}
          className="w-full text-prose font-mono bg-surface border border-app-border rounded px-2 py-1.5 resize-none"
        />
        {error && <div className="text-compact text-red-500">{error}</div>}
        <div className="flex justify-end">
          <button type="submit" data-answer-send="" aria-keyshortcuts={ARIA_MOD_ENTER} disabled={submitting} className="flex items-center gap-1.5 px-3.5 py-1.5 text-prose font-medium rounded-md bg-primary text-white hover:bg-primary-hover disabled:bg-app-text-muted/30 disabled:cursor-not-allowed">
            {submitting ? <Spinner size={11} box={13} tone="current" /> : <Send size={13} />}
            {submitting ? tr('ask.sending') : tr('ask.send')}
            <ButtonKey keys={MOD_ENTER} tone={!submitting ? 'fill' : 'plain'} />
          </button>
        </div>
      </form>
    );
  }

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        if (!allRequiredFilled || submitting) return;
        onSubmit(values);
      }}
      className="space-y-2 outline-none bg-app-hover/30 border border-amber-500/25 rounded-md px-3 py-2.5 mt-1.5"
      data-testid={`tool-input-form-${toolCallId}`}
    >
      {message && <div className="text-prose leading-snug text-app-text">{message}</div>}
      {/* `<div>` e non `<label>`: da quando il campo `enum` è il `Select`
          dell'app — un bottone che apre un menu, non un elemento di modulo — una
          `<label>` avvolgente renderebbe il nome del campo un secondo grilletto.
          Ogni controllo porta quindi il proprio nome accessibile a mano. */}
      {fields.map((f) => (
        <div key={f.name} className="block text-prose">
          <span className="text-app-text">
            {f.name}
            {f.required && <span className="text-red-500 ml-0.5">*</span>}
          </span>
          {f.type === 'boolean' ? (
            <input
              type="checkbox"
              checked={values[f.name] === true}
              onChange={(e) => setValues((prev) => ({ ...prev, [f.name]: e.target.checked }))}
              disabled={submitting}
              aria-label={f.name}
              className="ml-2"
            />
          ) : f.type === 'enum' ? (
            <div className="mt-0.5">
              <Select
                value={(values[f.name] as string) || ''}
                onChange={(v) => setValues((prev) => ({ ...prev, [f.name]: v }))}
                disabled={submitting}
                ariaLabel={f.name}
                className="w-full"
                options={[
                  { value: '', label: '-' },
                  ...f.enum!.map((opt) => ({ value: opt, label: opt })),
                ]}
              />
            </div>
          ) : (
            <input
              type={f.type === 'number' ? 'number' : 'text'}
              value={(values[f.name] as string | number) ?? ''}
              onChange={(e) => {
                const raw = e.target.value;
                setValues((prev) => ({
                  ...prev,
                  [f.name]: f.type === 'number' ? (raw === '' ? '' : Number(raw)) : raw,
                }));
              }}
              disabled={submitting}
              aria-label={f.name}
              className="mt-0.5 w-full text-prose bg-surface border border-app-border rounded px-2 py-1.5"
            />
          )}
        </div>
      ))}
      {error && <div className="text-compact text-red-500">{error}</div>}
      <div className="flex justify-end">
        <button type="submit" data-answer-send="" aria-keyshortcuts={ARIA_MOD_ENTER} disabled={!allRequiredFilled || submitting} className="flex items-center gap-1.5 px-3.5 py-1.5 text-prose font-medium rounded-md bg-primary text-white hover:bg-primary-hover disabled:bg-app-text-muted/30 disabled:cursor-not-allowed">
          {submitting ? <Spinner size={11} box={13} tone="current" /> : <Send size={13} />}
          {submitting ? tr('ask.sending') : tr('ask.send')}
          <ButtonKey keys={MOD_ENTER} tone={allRequiredFilled && !submitting ? 'fill' : 'plain'} />
        </button>
      </div>
    </form>
  );
}

interface SchemaField {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'enum';
  required: boolean;
  enum?: string[];
}

/**
 * Tiny subset parser for elicitation schemas. Accepts a JSON Schema that
 * looks like `{ type: 'object', properties: {...}, required: [...] }`
 * with each property being one of string/number/boolean or an enum of
 * strings. Returns null when the schema is more complex than that —
 * the caller falls back to a raw JSON textarea.
 */
function parseElicitationFields(schema: unknown): SchemaField[] | null {
  if (!schema || typeof schema !== 'object') return null;
  const s = schema as Record<string, unknown>;
  if (s.type !== 'object' || !s.properties || typeof s.properties !== 'object') return null;
  const props = s.properties as Record<string, unknown>;
  const required = Array.isArray(s.required) ? (s.required as string[]) : [];
  const fields: SchemaField[] = [];
  for (const [name, propRaw] of Object.entries(props)) {
    if (!propRaw || typeof propRaw !== 'object') return null;
    const prop = propRaw as Record<string, unknown>;
    if (Array.isArray(prop.enum)) {
      // Only string enums for now — anything richer is too schema-y for
      // a 200-line form runtime.
      if (prop.enum.every((e) => typeof e === 'string')) {
        fields.push({ name, type: 'enum', required: required.includes(name), enum: prop.enum as string[] });
        continue;
      }
      return null;
    }
    if (prop.type === 'string' || prop.type === 'number' || prop.type === 'boolean') {
      fields.push({ name, type: prop.type, required: required.includes(name) });
      continue;
    }
    return null;
  }
  return fields;
}

function RawForm({
  submitting, error, onSubmit, toolCallId,
}: {
  submitting: boolean;
  error: string | null;
  onSubmit: (text: string) => Promise<void>;
  toolCallId: string;
}) {
  const tr = useT();
  const [text, setText] = useState(() => readAskDraft(toolCallId)?.text ?? '');
  useEffect(() => { writeAskDraft(toolCallId, { text }); }, [toolCallId, text]);
  const formRef = useRef<HTMLFormElement>(null);
  useAnswerKeys(formRef, { id: toolCallId, canSend: !!text.trim(), busy: submitting, blocking: true, onSend: () => formRef.current?.requestSubmit() });
  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        if (submitting || !text.trim()) return;
        onSubmit(text);
      }}
      className="space-y-2 outline-none bg-app-hover/30 border border-amber-500/25 rounded-md px-3 py-2.5 mt-1.5"
    >
      <div className="flex items-center gap-1.5 text-mini font-medium uppercase tracking-wide text-amber-600 dark:text-amber-400">
        <HelpCircle size={12} />
        <span>{tr('tool.agentWaits')}</span>
      </div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={submitting}
        rows={3}
        placeholder={tr('ask.answerPlaceholder')}
        className="w-full text-prose bg-surface border border-app-border rounded px-2 py-1.5 resize-none"
      />
      {error && <div className="text-compact text-red-500">{error}</div>}
      <div className="flex justify-end">
        <button type="submit" data-answer-send="" aria-keyshortcuts={ARIA_MOD_ENTER} disabled={submitting || !text.trim()} className="flex items-center gap-1.5 px-3.5 py-1.5 text-prose font-medium rounded-md bg-primary text-white hover:bg-primary-hover disabled:bg-app-text-muted/30 disabled:cursor-not-allowed">
          {submitting ? <Spinner size={11} box={13} tone="current" /> : <Send size={13} />}
          {submitting ? tr('ask.sending') : tr('ask.send')}
          <ButtonKey keys={MOD_ENTER} tone={!submitting && !!text.trim() ? 'fill' : 'plain'} />
        </button>
      </div>
    </form>
  );
}
