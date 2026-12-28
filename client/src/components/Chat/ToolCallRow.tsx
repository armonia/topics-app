import { createElement, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { useT, useLocale } from '../../hooks/useT';
import { ChevronDown, ChevronRight, Clock, HelpCircle, PenLine, ShieldOff, X } from 'lucide-react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { loaderActivityForTool } from '../Layout/loaderState';
import type { ToolCall, ToolUserResponse } from '../../types';
import type { PlanDecisionHandler } from './planDetection';
import { resolveToolDetail, buildToolDisplayLabel } from './toolDetail';
import { runningShellOutput } from './runningShellTail';
import { RowSummary } from './RowSummary';
import { SilentShellStatus } from './SilentShellStatus';
import { ToolCardBody } from './ToolCards';
import { toolCardHasBody } from './toolCardBody';
import { callSaysItRuns, heldCommandOf, receivedBytesOf, withoutHeldLine } from './runningShellTail';
import { RunningCallStatus } from './RunningCallStatus';
import { shellPhaseOf } from './silentShell';
import { iconForCall } from './toolIcons';
import { isEmptySubAgent, workKindOf } from './workKind';
import { ToolPermissionRow } from './ToolPermissionRow';
import { QuestionAnswerCard, QuestionAnswerRecap } from './QuestionAnswer';
import type { AskedQuestion } from './questionAnswers';
import { TurnHeaderContext } from './turnHeaderContext';
import { useUsageText } from '../../state/quotaRate';
import { shortTokens } from '../../lib/formatTokens';
import { formatDurationMs, toolNameLabel } from './toolGrouping';
import { chatApi } from '../../lib/api';
import { DeckAskContext } from './deckAskContext';
import { editedPlanFrom, isActionsPanel, planDecisionFrom } from '../../../../shared/plan-decision';
import { useSettledMetricClass } from './settledMetrics';
import { isAwaitingHuman } from '../../../../shared/types';
import { autoOpenSchedule, bodyIsOpen } from './toolRowDisclosure';
import { ErrorBoundary } from '../Shared/ErrorBoundary';
import { ActionsPanelRow } from './ActionsPanel';
import { SpinnerFallback } from '../Shared/Spinner';
import { ToolDetailFetchStatus, type ToolDetailFetchState } from './ToolDetailFetchStatus';
import { TranscriptRowResizeContext } from './transcriptRowResize';
import { useDisclosureToggle } from './transcriptDisclosure';
import { DisclosureBody } from './DisclosureBody';
import { isCommandCall } from '../../../../shared/agent-action';
import { FindToolIdContext, useFindFocusTool } from '../../state/chatFindFocus';
import { CHAT_BOTTOM_GUTTER_PX, COMPOSER_HEIGHT_PROPERTY } from './useComposerDock';
import { startVisibleInterval } from '../../state/documentVisibility';
import { useLearnedPhrases } from '../../state/toolPhraseFallback';
import { useCardNamedByTitle } from '../../lib/boardTasksStore';

/**
 * Where a `scrollIntoView` of the row lands (the row a failure badge opened):
 * below the tab bar and above the composer, the two glass bands the transcript
 * runs under. On the row and not as the scroller's `scroll-padding`: Chromium
 * also scrolls a header clicked inside that padding into view as it takes the
 * focus, before a fold's hold reads where the header was, and the transcript
 * moved under the pointer (chat-accordion-no-shift on Chromium).
 */
const SCROLL_LANDING = {
  scrollMarginTop: 'var(--chat-gutter, 0px)',
  scrollMarginBottom: `calc(var(${COMPOSER_HEIGHT_PROPERTY}, 0px) + ${CHAT_BOTTOM_GUTTER_PX}px)`,
};

// The answer form only exists for the few calls that stop and ask, so it does
// not belong in the entry. It is also the ONE lazy surface here that appears
// mid-turn without a gesture from whoever is watching. On a stale client the
// chunk can 404 (the published bundle is swept 30 min after a rebuild), and
// that error must not climb to the PaneKeepAlive boundary and replace the
// whole chat pane: the local boundary below keeps the damage inside the card.
const ToolInputForm = lazy(async () => {
  const { ToolInputForm: C } = await import('./ToolInputForm');
  return { default: C };
});

/**
 * Live elapsed readout for a call that hasn't settled — ticks every second
 * from `since`. The "hot" signal that time is really passing inside this
 * tool. Hidden for the first ~second so instant tools don't blink a "0.9s"
 * in and out.
 *
 * It also runs while the tool is `waiting_for_input`: there the clock is
 * measuring the HUMAN, and that number is the most useful thing in the row
 * ("this agent has been blocked on me for 4m"). `tone` recolours it so the
 * two readings aren't confused.
 */
export function ElapsedTimer({ since, tone, title }: { since: number; tone?: string; title?: string }) {
  // Elapsed lives in state and is advanced by the interval — render stays
  // pure (no Date.now() during render, react-hooks/purity).
  const [ms, setMs] = useState(0);
  useEffect(() => {
    const update = () => setMs(Date.now() - since);
    update();
    return startVisibleInterval(update, 1000);
  }, [since]);
  if (ms < 900) return null;
  return (
    <span
      className={`text-mini tabular-nums ${tone ?? 'text-app-text-muted'}`}
      data-testid="tool-elapsed"
      title={title}
    >
      {formatDurationMs(ms)}
    </span>
  );
}


interface Props {
  toolCall: ToolCall;
  /**
   * Optional override for the row label. Defaults to the canonical
   * display name from `buildToolDisplayLabel(detail)` (e.g. "Read",
   * "Shell"). Provider-specific renderers can pass a richer label.
   */
  label?: string;
  /**
   * Session key the tool belongs to — required to submit the user's
   * answer when `toolCall.status === 'waiting_for_input'`. Absent
   * disables the input form (the row still renders, with a hint).
   */
  sessionKey?: string;
  /**
   * La decisione presa su un piano proposto.
   *
   * Il pannello è quello di sempre (`ToolInputForm`), e la risposta si registra
   * come tutte le altre — ma qui non c'è nessun tool sospeso da sbloccare: il
   * turno è già finito, e a farlo ripartire è un messaggio nuovo con
   * l'autonomia giusta. Quel messaggio lo manda chi possiede la sessione, non
   * questa riga: la riga si limita a dire che cosa hai scelto.
   */
  onPlanDecision?: PlanDecisionHandler;
  /**
   * The DB id of the message this toolCall belongs to. Needed for the lazy
   * load: when the history payload has blanked `output`/`content`/`result`
   * and cut the long strings of `detail` and `args` to their head, the first
   * opening of the row fetches the whole thing from
   * `GET /api/messages/:messageId/tool/:toolCallId/detail`.
   * Absent for streaming rows (their blocks always arrive whole).
   */
  messageId?: string;
  /**
   * The group opened ON this row (the «✗ N fallite» badge of ToolGroupRow):
   * ring it, open it and bring it into view. Transient, the group clears it.
   */
  highlighted?: boolean;
}

/**
 * How long a click on a trimmed row waits for its whole output before opening
 * anyway, on the loading line. A local fetch lands in tens of milliseconds; the
 * bound is for a slow link, where a row that does nothing for longer reads as
 * broken.
 */
const DETAIL_REVEAL_WAIT_MS = 600;

/**
 * One inline tool-call row. Borderless, single-line header (chevron, icon,
 * name + summary, status); click to reveal a typed body card matching the
 * tool kind (shell terminal, read content, edit diff, sub-agent log, etc.).
 *
 * The detail comes from `tc.detail` when the server's normalizer set it; the
 * client falls back to `deriveToolDetail` for legacy messages persisted
 * before the normalization layer existed. Both paths land in the same
 * `<ToolCardBody>` dispatcher so a Bash tool from 6 months ago and one
 * streaming right now render identically.
 */
/**
 * `memo` perché durante lo streaming il ramo `blocks` di `MessageContent` si
 * ri-renderizza a ogni token, e senza confronto ogni riga di tool già conclusa
 * si ridisegnava insieme all'ultima. L'invariante che lo rende CORRETTO esiste
 * già ed è deliberata: `useChat.ts` costruisce sempre un `newTc` nuovo quando un
 * tool cambia — testualmente "so React.memo sees a real prop change" — quindi
 * una riga aggiornata ha davvero una prop diversa e non resta indietro.
 */
/**
 * Whether the element's text is clipped by its box right now (`truncate` cuts
 * it with an ellipsis, so scrollWidth then exceeds clientWidth). Measured after
 * mount and after every text change (one frame later, so the layout is final),
 * and on every resize of the box, so it follows the pane width the way the
 * reader sees the row.
 */
function useIsTextCut(ref: RefObject<HTMLElement | null>, text: string | undefined): boolean {
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current;
      // A hidden pane has clientWidth 0: nothing is measurable there, so keep
      // the last answer instead of reading 0 > 0 as "not cut".
      if (!el || el.clientWidth === 0) return;
      setCut(el.scrollWidth > el.clientWidth);
    };
    measure();
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, text]);
  return cut;
}

export const ToolCallRow = memo(function ToolCallRow({ toolCall, label, sessionKey, messageId, onPlanDecision, highlighted }: Props) {
  useLearnedPhrases(); // a model-written tool phrase arriving re-renders the row with its sentence and icon
  const tr = useT(), locale = useLocale();
  const usageText = useUsageText();
  const { metered, onPlan = true } = useContext(TurnHeaderContext) ?? {};
  const rowRef = useRef<HTMLDivElement>(null);
  const settledMetricClass = useSettledMetricClass('tool');
  // The row the failure badge opened the group on opens itself, so the error
  // reads without a second click. Two cases: mounted highlighted (the group
  // was closed, its rows are born with that click) or highlighted later (the
  // group was already open). It opens on the EDGE of the highlight, not while
  // it lasts, or it would close again when the highlight fades.
  const [open, setOpen] = useState(() => !!highlighted);
  const [wasHighlighted, setWasHighlighted] = useState(!!highlighted);
  if (!!highlighted !== wasHighlighted) {
    setWasHighlighted(!!highlighted);
    if (highlighted) setOpen(true);
  }

  // Lazy body: the history payload ships a tool call in its closed-row form —
  // the large text fields of `detail` (output, content, result) blank, every
  // other long string of `detail` and `args` cut to its head — and leaves
  // `toolCall.detailBytes` / `toolCall.argsBytes` > 0 as the signal. The first
  // time the row is actually opened, we fetch the whole detail AND args from
  // GET /api/messages/:id/tool/:id/detail and merge them in. The fetched
  // object lives only in this component state and dies with the unmount:
  // nothing pollutes the store, and nothing travels on the wire until the
  // user explicitly opens the row.
  const [fetched, setFetched] = useState<{ detail: Record<string, unknown> | null; args: Record<string, unknown> | null } | null>(null);
  // The fetch state is shown: without it, an output on its way and a lost one
  // (404, network) were the same card, a command with nothing under it. Only
  // the OUTCOME is stored, per id; "loading" is derived below (open, trimmed,
  // no outcome yet) instead of being set inside the effect.
  const [fetchOutcome, setFetchOutcome] = useState<{ forId: string; state: 'done' | 'error'; error?: string } | null>(null);
  const fetchedForRef = useRef<string | null>(null);
  const strippedBytes = (toolCall.detailBytes ?? 0) + (toolCall.argsBytes ?? 0);

  // Resolve the detail (server-provided or fallback derivation) and the
  // user-facing display name + summary. Sub-agent rows are auto-expanded
  // because their action log IS the primary signal — collapsed they'd hide
  // the entire reason for showing the row.
  // When the payload has trimmed the call, merge the lazily-fetched pieces
  // back: the whole `args` feed the fallback derivation (a row with no typed
  // `detail` draws its command and path from there), the whole `detail`
  // overlays the typed one. Whatever the body shows, copies or opens from
  // here on is the full text, never the preview.
  //
  // Until the fetch lands, a row whose payload was trimmed while it was on
  // screen goes on showing the whole call it already had. The history that
  // closes a turn ships previews, and an open live body used to swap its
  // output for the "loading the full output" line for one frame and back: a
  // 12 px wobble at the end of every tool turn (UI audit 2026-09-29, core:F02).
  const [lastWhole, setLastWhole] = useState<ToolCall | null>(null);
  if (strippedBytes === 0 && lastWhole !== toolCall) setLastWhole(toolCall);
  const bridging = strippedBytes > 0 && !fetched && lastWhole !== null && lastWhole.id === toolCall.id;
  const shownCall = bridging ? { ...toolCall, args: lastWhole.args, detail: lastWhole.detail, result: lastWhole.result } : toolCall;
  const wholeCall = fetched?.args ? { ...shownCall, args: fetched.args } : shownCall;
  const baseDetail = resolveToolDetail(withoutHeldLine(wholeCall));
  const detail = fetched?.detail ? { ...baseDetail, ...fetched.detail } : baseDetail;
  const display = useCardNamedByTitle(detail, buildToolDisplayLabel(detail, toolCall.name));
  const summaryRef = useRef<HTMLSpanElement>(null);
  const summaryCut = useIsTextCut(summaryRef, display.summary);
  const Icon = iconForCall(toolCall.name, detail);
  const workKind = workKindOf(toolCall.name, detail);
  const status = toolCall.status ?? 'pending';
  // A call the server marked `pending` has NOT started: the native runtime
  // announces it while the model writes it and runs it after the calls before
  // it in the round. It gets no spinner, no stopwatch and no live body, or a
  // call queued behind a long shell reads as stuck on a command that never
  // ran. A row with no status at all (old rows) keeps reading as running.
  const isQueued = toolCall.status === 'pending';
  // A shell call with no command yet is not waiting for its turn: it is being
  // written, even before the first piece of the command has arrived.
  // Claude Code announces its calls `running`, clock included, while the model
  // still writes them: the row says the same words there.
  const isRunning = status === 'running' || toolCall.status === undefined;
  const isWriting = (isQueued || isRunning) && (!!toolCall.inputStreaming || (detail.type === 'shell' && !detail.command) || (detail.type === 'write' && !detail.content));
  // A file fills its card while it is written, and stays open through the
  // moment it waits for its turn (CHAT-TOOL-19).
  const isFileCall = detail.type === 'write' || detail.type === 'edit';
  const showsFile = isQueued && isFileCall && (detail.type === 'write' ? !!detail.content : !!(detail.newString || detail.oldString));
  const held = heldCommandOf(toolCall);
  const shellPhase = shellPhaseOf({ isQueued, isRunning, isWriting, held, hasOutput: !!runningShellOutput(toolCall) || (detail.type === 'shell' && !!detail.output), toolName: toolCall.name });
  const saysItRuns = isRunning && !isWriting && callSaysItRuns(detail);
  // A row born during the live turn fades in where it stands; a row from the
  // history (already settled when it mounts) just is there.
  const [enteredLive] = useState(() => isQueued || (status === 'running' && !!toolCall.startedAt));
  const isWaiting = status === 'waiting_for_input';
  // Un PERMESSO non è una domanda: stato suo, pannello suo, decisione
  // tipizzata. Ma per tutto ciò che chiede «la palla è dell'umano?» — la
  // riga aperta, niente cronometro che scorre, il cerchietto ambra — sono
  // lo stesso fatto, quindi condividono `isHumanTurn`.
  const isAwaitingPermission = status === 'awaiting_permission';
  const isHumanTurn = isAwaitingHuman(status);
  const isError = status === 'error';

  // True when the whole point of the call is the question — the SDK's
  // `AskUserQuestion`, its Topics MCP bridge twin, or the BARE name the native
  // runtime uses (it imports the same handlers without a fleet prefix). See
  // server/providers/ask-user-detector.ts, which matches the same three names.
  // For those the args and the form are the same content, so the row shows
  // the form alone; every other suspended tool keeps its card too.
  const isQuestionTool = toolCall.name === 'AskUserQuestion'
    || toolCall.name === 'ask_user_question'
    || toolCall.name.endsWith('__ask_user_question');
  const askIsTheWholeCall = toolCall.userInputSchema?.kind === 'questions' && isQuestionTool;
  // A QUESTION THAT ENDED WITHOUT AN ANSWER says so in plain words, not as a
  // red stack of "Error" text: the person needs to know the panel is closed
  // and why, not what the bridge threw. The raw error stays on the tooltip.
  const questionEnded = isError && isQuestionTool && !toolCall.userResponse;
  const questionEndedText = !questionEnded ? null
    : toolCall.askEnded === 'cancelled' ? tr('chat.question.ended.cancelled')
      : toolCall.askEnded === 'superseded' ? tr('chat.question.ended.superseded')
        : tr('chat.question.ended.other');
  // THE ANSWER GIVEN stays readable on the closed row. It used to live only
  // inside the collapsible body, which closes when the tool finishes: once
  // answered, nothing of the choice was left on screen (reported 04/10). It
  // holds for every row that asked something (the question, its MCP twin, a
  // plan to approve), so it does not hang on `isQuestionTool`. The options come
  // from the persisted schema; old rows without one fall back to `detail`.
  const answer = toolCall.userResponse && status !== 'waiting_for_input' ? toolCall.userResponse : null;
  const askedQuestions: readonly AskedQuestion[] = toolCall.userInputSchema?.kind === 'questions'
    ? toolCall.userInputSchema.questions
    : detail.type === 'ask_user' ? detail.questions : [];

  // Auto-open rows that NEED to be open: sub-agent (action log is the
  // primary signal), waiting_for_input (the form is the row's whole
  // reason for showing), and RUNNING tools — the open body is the live
  // preview of what the agent is doing right now; it collapses back on
  // completion so finished rows stay compact. Honor user toggles afterwards.
  //
  // CHAT-TOOL-03 anti-flash gating: the running auto-open engages only after
  // AUTO_OPEN_DELAY_MS of sustained running (instant tools never flash), and
  // once engaged it lingers AUTO_OPEN_MIN_DWELL_MS past completion so a
  // sub-second tool stays readable instead of blinking.
  const [userToggled, setUserToggled] = useState(false);
  const [autoOpen, setAutoOpen] = useState(false);
  // The chat find bar landed on a result inside this call (CHAT-FIND-02): the
  // row opens on the edge of that, as for the failure badge above, and stays
  // as the reader leaves it. Opening fetches the whole output below
  // (`loadDetail`), which is where the word is.
  const findSeq = useFindFocusTool(toolCall.id);
  const [seenFindSeq, setSeenFindSeq] = useState(0);
  if (findSeq !== 0 && findSeq !== seenFindSeq) {
    setSeenFindSeq(findSeq);
    setUserToggled(true);
    setOpen(true);
  }
  const autoOpenedAtRef = useRef(0);
  useEffect(() => {
    // The rule itself lives in `toolRowDisclosure.ts`, where a test can reach
    // it; this effect is only the timer that carries it out. An answered
    // question that still reads `running` has no live output to preview, only
    // the model reading the answer: opening its body would swap the one-line
    // recap for the full card, and a window that was not the one answering
    // (slower, or in the background) never got to read the choice.
    const plan = autoOpenSchedule((isRunning || showsFile) && !answer, autoOpen, autoOpenedAtRef.current, Date.now());
    if (!plan) return;
    const t = setTimeout(() => {
      if (plan.action === 'open') {
        autoOpenedAtRef.current = Date.now();
        setAutoOpen(true);
      } else {
        setAutoOpen(false);
      }
    }, plan.delayMs);
    return () => clearTimeout(t);
  }, [isRunning, showsFile, answer, autoOpen]);
  const effectiveOpen = bodyIsOpen({
    userToggled,
    open,
    isSubAgent: detail.type === 'sub_agent' || detail.type === 'task_card',
    isHumanTurn,
    autoOpen,
  });
  // The body opens and closes by animating its height from the header down
  // (`DisclosureBody`), and the transcript hears it in the layout phase of the
  // change (`transcriptRowResize.ts`): a live body that opens by itself in a
  // pinned chat is followed frame by frame instead of jumping after it
  // (core:F02). A body opened BY HAND keeps its header where it was instead
  // (`transcriptDisclosure.ts`): the hold set by the click vetoes that follow.
  const onRowResize = useContext(TranscriptRowResizeContext);
  const deckAskId = useContext(DeckAskContext);
  const disclose = useDisclosureToggle();
  useEffect(() => {
    if (!highlighted) return;
    // `?.` on the method too: old WebKit and layout-less test benches lack it.
    rowRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [highlighted]);

  // Lazy fetch: the first time a trimmed row is opened (or pressed, see
  // `onPointerDown`), we pull the whole detail and args from the server and
  // merge them in. One request per call: a second ask gets the first promise.
  const detailRequestRef = useRef<Promise<void> | null>(null);
  const loadDetail = useCallback((): Promise<void> => {
    if (!messageId || strippedBytes === 0) return Promise.resolve();
    if (fetchedForRef.current === toolCall.id && detailRequestRef.current) return detailRequestRef.current;
    fetchedForRef.current = toolCall.id;
    const forId = toolCall.id;
    const request = chatApi.fetchToolDetail(messageId, toolCall.id).then(({ detail: fullDetail, args: fullArgs }) => {
      const asRecord = (v: unknown): Record<string, unknown> | null =>
        v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      const next = { detail: asRecord(fullDetail), args: asRecord(fullArgs) };
      if (next.detail || next.args) setFetched(next);
      setFetchOutcome({ forId, state: 'done' });
    }).catch((err: unknown) => {
      // The row still renders with the trimmed call, but it SAYS the rest did
      // not arrive: a blank output here is a lost one, not an empty one.
      setFetchOutcome({ forId, state: 'error', error: err instanceof Error ? err.message : String(err) });
    });
    detailRequestRef.current = request;
    return request;
  }, [messageId, toolCall.id, strippedBytes]);
  // Opened by anything but a click (the failure badge, a live auto-open).
  useEffect(() => {
    if (effectiveOpen) void loadDetail();
  }, [effectiveOpen, loadDetail]);
  const outcome = fetchOutcome?.forId === toolCall.id ? fetchOutcome : null;

  // A CLICK ON A TRIMMED ROW OPENS ONTO ITS WHOLE OUTPUT, not onto a loading
  // line that the output then pushes down a moment later (a second change of
  // height after the one the click asked for). The reveal waits for the fetch,
  // which the press of the button has already started, up to a bound: past it
  // the row opens on the loading line rather than look dead. Meanwhile the
  // chevron turns into a spinner of the same size, and the view is already held.
  const [revealing, setRevealing] = useState(false);
  const onToggle = useCallback((e: MouseEvent<HTMLElement>) => {
    if (revealing) return;
    const anchor = e.currentTarget;
    const opening = !effectiveOpen;
    disclose(anchor);
    const waitFor = opening && messageId && strippedBytes > 0 && !fetched && !outcome && !bridging ? loadDetail() : null;
    if (!waitFor) {
      setUserToggled(true);
      // What is SHOWN flips, not the stored click: a sub-agent row is open
      // by default with `open` still false, and flipping `open` made the first
      // click on it a no-op.
      setOpen(opening);
      return;
    }
    setRevealing(true);
    const bound = new Promise<void>((resolve) => { setTimeout(resolve, DETAIL_REVEAL_WAIT_MS); });
    void Promise.race([waitFor, bound]).then(() => {
      setRevealing(false);
      // Held again from the moment the body really changes: the wait may have
      // outlasted the first hold.
      if (anchor.isConnected) disclose(anchor);
      setUserToggled(true);
      setOpen(true);
    });
  }, [revealing, effectiveOpen, disclose, messageId, strippedBytes, fetched, outcome, bridging, loadDetail]);
  const onPointerDown = useCallback(() => {
    if (!effectiveOpen && strippedBytes > 0) void loadDetail();
  }, [effectiveOpen, strippedBytes, loadDetail]);

  const fetchState: { state: ToolDetailFetchState; error?: string } = outcome
    ? outcome
    : effectiveOpen && messageId && strippedBytes > 0 && !bridging ? { state: 'loading' } : { state: 'idle' };

  // C'è davvero qualcosa da aprire? Una `Skill` senza istruzioni — cioè ogni
  // riga scritta prima che il provider imparasse a raccoglierle — apriva un
  // riquadro vuoto: il chevron prometteva un corpo che non esisteva. Senza
  // corpo la riga non offre il gesto (e non ne finge nemmeno lo spazio: il
  // posto del chevron resta, o le righe non si allineerebbero più).
  const hasBody =
    toolCardHasBody(detail, strippedBytes) || isHumanTurn || isError || !!toolCall.error || !!toolCall.userResponse
    // Una decisione presa su un permesso è la traccia che si va a rileggere:
    // la riga si richiude (la palla non è più tua) ma deve restare APRIBILE,
    // come già fa una domanda a cui hai risposto.
    || !!toolCall.permissionOutcome
    // A call with no arguments has at least this to say while it works.
    || saysItRuns;

  // Una riga che non si apre e non dice perché si legge come una riga ROTTA —
  // tanto più dopo che si apriva (su un riquadro vuoto, ma si apriva). Il
  // motivo vero è che non c'è niente da mostrare, e vale la pena dirlo: sulle
  // `Skill` è quasi sempre perché la chiamata è anteriore alla correzione che
  // ha insegnato al provider a raccogliere le istruzioni caricate.
  const emptyReason = hasBody
    ? undefined
    : detail.type === 'skill'
      ? tr('names.skillNotRecorded')
      : tr('names.nothingToShow');

  // What this action took, in the unit every surface uses; the title says it is the action's, not the turn's.
  const costLabel = usageText({ listCents: onPlan ? toolCall.costCents : null, costCents: toolCall.costCents, metered, tokens: toolCall.tokens });
  const costTitle = costLabel
    ? tr('chat.tool.usageTitle', { tokens: toolCall.tokens ? tr('usage.tokens', { n: shortTokens(toolCall.tokens, locale) }) : '' }).trim()
    : undefined;

  // The header's content, the same in the button (a row with a body) and in
  // the plain row (nothing to open).
  // Every row has the same grid: icon, name, what it is about, then what is
  // live (clock, cost, loader) and, last, the open/close cue. A sub-agent's
  // line is prose, not a command, so it has no parentheses and no mono face.
  const isSubAgent = detail.type === 'sub_agent' || detail.type === 'task_card';
  const headerInner = (
        <>
        {/* `Icon` is a stable Lucide component from iconForDetail()'s static
            lookup, not one defined during render; createElement is the
            lint-clean equivalent of `<Icon/>` (react-hooks/static-components). */}
        {createElement(Icon, { size: 13, className: `flex-shrink-0 ${isRunning ? 'text-primary' : 'text-app-text-muted'}` })}
        {/* Claude Code-style header: `Shell(bun test)` / `Read(App.tsx)` — la
            COSA sta dentro le parentesi a pieno contrasto, non come ripensamento
            smorto accanto.
            Il gruppo nome+argomento è l'UNICA parte che si restringe: prima il
            nome era `flex-shrink-0` e in una pane stretta a essere tagliati
            erano durata, costo ed esito — cioè la colonna di destra, che è
            larga uguale per tutte le righe e non avrebbe mai dovuto cedere.
            Le parentesi stanno FUORI dal troncamento: dentro, quella di
            chiusura spariva su ogni argomento lungo, cioè quasi sempre. */}
        <span className="flex-1 min-w-0 flex items-baseline gap-1">
          {/* L'esito si dice SOLO quando è cattivo, e si dice qui, accanto al
              nome. Una spunta verde su ogni riga conclusa confermava la norma —
              cioè non diceva niente — e teneva occupata una colonna a destra
              per tutte le righe pur di servirne una su cento. */}
          {isError && <X size={11} className="flex-shrink-0 text-red-500 self-center" aria-label={tr('tool.failed')} />}
          <span
            data-testid="tool-call-name"
            className={`flex-shrink-0 truncate font-medium ${display.summary ? 'max-w-[55%]' : ''} ${isRunning ? 'text-primary' : isError ? 'text-red-500' : 'text-app-text'}`}
          >
            {label ?? toolNameLabel(isQuestionTool ? 'AskUserQuestion' : display.name, tr)}
          </span>
          {display.summary && isSubAgent && (
            <span
              className="ml-1 min-w-0 flex items-baseline text-mini text-app-text-secondary"
              title={`${toolNameLabel(display.name, tr)}${display.tooltip ? ` · ${display.tooltip}` : ''}`}
            >
              {/* min-w-0: as a flex item it must be allowed to shrink, or it
                  never overflows and the cut measurement always reads false. */}
              <span ref={summaryRef} className="min-w-0 truncate">{display.summary}</span>
            </span>
          )}
          {display.summary && !isSubAgent && (
            <RowSummary detail={detail} display={display} summaryRef={summaryRef} streaming={!!toolCall.inputStreaming} />
          )}
        </span>
        {/* The chevron is a hover/focus cue, hidden until the row is hovered or
            focused, but its 12px slot is always reserved so nothing shifts when
            it appears and the rows with no body keep the same columns. Touch
            (`coarse:`) shows it always. It sits AFTER the text, as in the
            Thinking row: no empty column on the left. The `revealing` spinner
            is a state and always shows. */}
        <span className="w-3 flex-shrink-0 inline-flex justify-center" aria-hidden={hasBody && revealing ? undefined : true}>
          {hasBody && revealing ? (
            <SparkLoader className="flex-shrink-0" activity={loaderActivityForTool(toolCall.name, { command: isCommandCall(toolCall.name, toolCall.args) })} />
          ) : hasBody ? (
            effectiveOpen
              ? <ChevronDown size={12} className="text-app-text-muted opacity-0 transition-opacity group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 coarse:opacity-100" />
              : <ChevronRight size={12} className="text-app-text-muted opacity-0 transition-opacity group-hover/tool:opacity-100 group-focus-within/tool:opacity-100 coarse:opacity-100" />
          ) : null}
        </span>
        <span className="flex-shrink-0 inline-flex items-center gap-1.5">
          {/* Cronometro vivo SOLO mentre l'agente è davvero dentro al tool.
              In `waiting_for_input` non gira niente: la palla è dell'umano, e
              un contatore che scorre mentre si legge una domanda mette fretta
              senza dire niente di nuovo (l'attesa la annuncia già il cerchietto
              ambra qui accanto, col suo titolo). Stessa scelta del cronometro
              del turno, che durante l'attesa mostra il lavoro e sta fermo.
              Durata definitiva una volta che il risultato è arrivato; le righe
              vecchie senza timestamp non mostrano niente. */}
          {isRunning && typeof toolCall.startedAt === 'number' && (
            <ElapsedTimer since={toolCall.startedAt} />
          )}
          {/* Not started yet: what it is waiting for, in words. */}
          {(isQueued || isWriting) && (
            <span
              data-testid="tool-queued"
              data-phase={isWriting ? 'writing' : 'queued'}
              className="inline-flex items-center gap-1 text-mini text-app-text-muted"
            >
              {isWriting ? <PenLine size={11} aria-hidden="true" /> : <Clock size={11} aria-hidden="true" />}
              {tr(!isWriting ? 'tool.queued' : detail.type === 'shell' ? 'tool.writingInput' : isFileCall ? 'tool.writingFile' : 'tool.writingCall')}
            </span>
          )}
          {!isRunning && !isHumanTurn && typeof toolCall.startedAt === 'number' && typeof toolCall.endedAt === 'number' && toolCall.endedAt >= toolCall.startedAt && (
            <span className={`text-mini tabular-nums whitespace-nowrap text-app-text-muted ${settledMetricClass}`} data-testid="tool-duration">
              {formatDurationMs(toolCall.endedAt - toolCall.startedAt, locale)}
            </span>
          )}
          {/* Costo di QUESTA azione, accanto alla durata: la chiamata che l'ha
              decisa, non il totale del turno. Prezzo se il modello è noto,
              altrimenti i token. Assente sui messaggi vecchi. */}
          {costLabel && (
            <span className={`text-mini tabular-nums whitespace-nowrap text-app-text-muted ${settledMetricClass}`} data-testid="tool-cost" title={costTitle}>
              {costLabel}
            </span>
          )}
          {/* `waiting_for_input` is the new state: spinner is misleading
              ("we're working on it") because we're actually blocked on
              the user. Show a help-circle accent instead, matching the
              banner inside the form. Falls back to spinner for the
              pending/running cases that still mean the agent is busy. */}
          {isHumanTurn && (
            <HelpCircle
              size={11}
              className="text-amber-500"
              // Niente durata qui: senza un tick la si scriverebbe una volta e
              // resterebbe ferma su un valore vecchio — un numero sbagliato è
              // peggio di nessun numero. Da quanto aspetta lo dice il titolo del
              // cronometro del turno, che un tick ce l'ha.
              aria-label={tr('tool.awaitingYou')}
            />
          )}
          {/* Qui resta solo ciò che è VIVO: la rotella mentre l'agente è dentro
              al tool, il cerchietto ambra mentre la palla è tua. L'esito, buono
              o cattivo, sta accanto al nome. */}
          {isRunning && <SparkLoader className="flex-shrink-0" activity={loaderActivityForTool(toolCall.name, { command: isCommandCall(toolCall.name, toolCall.args) })} />}
        </span>
        </>
  );

  // A finished sub-agent call with nothing to say is not a row (see `isEmptySubAgent`).
  if (isEmptySubAgent(toolCall, detail)) return null;

  // A panel of actions (the saving-phase hold) is not a tool the agent ran: its own row, no technical line.
  if (isActionsPanel(toolCall.userInputSchema)) {
    return (
      <ActionsPanelRow
        rowRef={rowRef}
        style={SCROLL_LANDING}
        toolCall={toolCall}
        status={status}
        sessionKey={sessionKey}
        recapFallback={questionEndedText}
      />
    );
  }

  return (
    <div
      ref={rowRef}
      style={SCROLL_LANDING}
      data-testid={`tool-call-row-${toolCall.id}`}
      // Lo stato sta sulla RIGA, non su una colonna a destra. Ci stava finché
      // quella colonna portava la spunta: tolta la spunta — che confermava la
      // norma su ogni riga riuscita — quello span resta vuoto ogni volta che
      // l'azione non ha nemmeno durata o costo, e un contenitore vuoto non è
      // «visibile» per nessuno, test compresi. Lo stato è una proprietà della
      // riga, e adesso è scritto dove vive davvero.
      data-status={status}
      // A sub-agent (another chat that works and comes back) or background
      // work (a process that wakes the chat when it ends), when it is one.
      data-work-kind={workKind}
      data-highlighted={highlighted ? 'true' : undefined}
      // Flat, running or not: the live tool says so with its primary icon and
      // name, its clock and its loader. A tinted box with its own radius and a
      // negative margin put it off the grid of the rows around it.
      className={`text-compact rounded-md transition-colors ${enteredLive ? 'stream-fade' : ''} ${highlighted ? 'bg-red-500/5 ring-1 ring-inset ring-red-500/40' : ''}`}
    >
      {/* Un bottone SOLO se c'è qualcosa da aprire. Renderlo comunque e poi
          disabilitarlo sarebbe una promessa fatta e ritirata: chi naviga da
          tastiera ci si ferma sopra, il lettore di schermo annuncia un comando,
          e il click non fa niente. Senza corpo la riga è una riga e basta. */}
      {hasBody ? (
        <button
          type="button"
          onClick={onToggle}
          onPointerDown={onPointerDown}
          aria-expanded={effectiveOpen}
          aria-busy={revealing || undefined}
          className="group/tool w-full flex items-center gap-2 py-1 text-left text-app-text-secondary hover:text-app-text transition-colors coarse:min-h-11"
        >
          {headerInner}
        </button>
      ) : (
        <div className="group/tool w-full flex items-center gap-2 py-1 text-left text-app-text-secondary" title={emptyReason} data-empty="true">
          {headerInner}
        </div>
      )}
      {/* LA RIGA CHE RESTA NEL THREAD quando qualcuno ha tolto la barriera.
          Fuori dal riquadro apribile, di proposito: l'esito di un permesso lo
          si va a RILEGGERE (e sta bene dentro, dove il pannello era), ma un
          cambio di regime della sessione deve essere leggibile da chi scorre la
          chat senza aprire niente. È l'unico esito dei quattro che sopravvive
          alla riga su cui è stato deciso. */}
      {toolCall.permissionOutcome?.decision === 'allow_free' && (
        <div
          data-testid={`session-freed-${toolCall.id}`}
          className="ml-5 mb-1 flex items-start gap-1.5 rounded-md border border-amber-500/25 bg-amber-500/5 px-2 py-1 text-mini leading-snug text-amber-600 dark:text-amber-400"
        >
          <ShieldOff size={11} className="mt-0.75 flex-shrink-0" />
          <span>
            {tr('tool.freeMode.pre')} <strong>{tr('tool.freeMode.name')}</strong>
            {toolCall.permissionOutcome.actor ? tr('tool.freeMode.by', { who: toolCall.permissionOutcome.actor }) : ''}{tr('tool.freeMode.post')}
          </span>
        </div>
      )}
      {/* Outside the collapsible body: an ended question collapses like any
          finished row, and the one line saying it is closed must still show. */}
      {questionEndedText && (
        <div
          data-testid={`question-ended-${toolCall.id}`}
          title={toolCall.error}
          className="ml-5 mb-1 text-mini text-app-text-muted"
        >
          {questionEndedText}
        </div>
      )}
      {/* Outside the collapsible body for the same reason: the choice reads
          without opening the row, one line per question. Only while the row
          is closed: open, the card below says the same with every option, and
          with both the question read three times and the answer twice. */}
      {answer && !effectiveOpen && (
        <QuestionAnswerRecap
          toolCallId={toolCall.id}
          asked={askedQuestions}
          response={answer}
          schema={toolCall.userInputSchema}
          headerQuestion={detail.type === 'ask_user' ? display.summary : undefined}
        />
      )}
      {/* An answer whose asker was gone, saved and waiting for the chat to be
          free: the panel is closed, and it says the answer is on its way. */}
      {isQuestionTool && toolCall.answerRelay === 'queued' && (
        <div data-testid={`question-answer-queued-${toolCall.id}`} className="ml-5 mb-1 text-mini text-app-text-muted">{tr('chat.question.answerQueued')}</div>
      )}
      <FindToolIdContext.Provider value={toolCall.id}>
      <DisclosureBody open={effectiveOpen} className="ml-5 pb-1.5" onMotion={onRowResize ?? undefined}>
          {/* Pending input form takes precedence: when the agent is asking
              the user, the regular ToolCardBody (args/result preview) is
              not the primary signal — the form is. But it isn't a REPLACEMENT
              either: a tool that suspends mid-work (an MCP elicitation raised
              from inside a real call) still needs its usual card, because
              those args are the context you answer FROM. The single exception
              is the ask tool itself — its args *are* the questions, so echoing
              them above the radios would just say everything twice. */}
          {/* La riga resta anche DOPO la decisione: `permissionOutcome` la fa
              collassare in una riga sola che dice chi ha detto cosa. Senza,
              premuto il bottone il pannello spariva e della decisione non
              restava traccia — e una decisione sui permessi è esattamente ciò
              che si va a rileggere sei mesi dopo. */}
          {toolCall.permissionRequest && (isAwaitingPermission || toolCall.permissionOutcome) && sessionKey ? (
            <>
            <ToolCardBody detail={detail} isError={isError} isRunning={false} sessionKey={sessionKey} summaryCut={summaryCut} />
            <ToolPermissionRow
              request={toolCall.permissionRequest}
              outcome={toolCall.permissionOutcome}
              toolCallId={toolCall.id}
              onDecide={async (decision) => { await chatApi.permissionResponse(sessionKey, toolCall.id, decision); }}
            />
            </>
          ) : isWaiting && deckAskId === toolCall.id ? (
            <div data-testid={`question-in-deck-${toolCall.id}`} className="text-mini text-app-text-muted">{tr('questionsDeck.inBox')}</div>
          ) : isWaiting && toolCall.userInputSchema && sessionKey ? (
            <>
            {!askIsTheWholeCall && <ToolCardBody detail={detail} isError={isError} isRunning={false} sessionKey={sessionKey} summaryCut={summaryCut} />}
            <ErrorBoundary fallbackMessageKey="crash.toolInput">
            <Suspense fallback={<SpinnerFallback />}>
            <ToolInputForm
              schema={toolCall.userInputSchema}
              toolCallId={toolCall.id}
              sessionKey={sessionKey}
              // `detail` here is the one already merged with the lazily
              // fetched body, so the box offers the whole plan and not the
              // head the history payload shipped.
              planText={detail.type === 'plan' ? detail.text : undefined}
              onSubmit={async (response: ToolUserResponse) => {
                const decision = planDecisionFrom(response);
                // The WS broadcast that follows will flip status →
                // 'running' and persist `userResponse`; we don't need
                // to update local state here. If the server rejects
                // (404/502/503) the chatApi throws an ApiError with the
                // message attached, which `ToolInputForm` surfaces inline.
                await chatApi.toolResponse(sessionKey, toolCall.id, response);
                // Registrata la scelta, il lavoro riparte: la route ha solo
                // preso nota, perché di tool sospesi qui non ce n'è.
                if (decision !== null) onPlanDecision?.(decision, editedPlanFrom(response) ?? undefined);
              }}
            />
            </Suspense>
            </ErrorBoundary>
            </>
          ) : isWaiting && !sessionKey ? (
            <div className="text-mini text-amber-600 bg-amber-500/10 rounded px-2 py-1">{tr('chat.tool.noSessionContext')}</div>
          ) : answer && isQuestionTool ? (
            // An answered question: its options with the tick ARE the card. The
            // question card (the same options without the choice) and the tool
            // result (the same answer echoed by the bridge) would say it twice.
            <QuestionAnswerCard toolCallId={toolCall.id} asked={askedQuestions} response={answer} schema={toolCall.userInputSchema} />
          ) : (
            <>
            <ToolCardBody detail={detail} isError={isError} error={toolCall.error} isRunning={isRunning} sessionKey={sessionKey} liveResult={runningShellOutput(toolCall)} isWriting={isWriting} preview={autoOpen && !userToggled && !open} summaryCut={summaryCut} />
            {/* CHAT-TOOL-13/16: a command with nothing to show says what is happening. */}
            {detail.type === 'shell' && shellPhase && (
              <SilentShellStatus phase={shellPhase} since={held?.since ?? toolCall.startedAt} command={detail.command} />
            )}
            {/* CHAT-TOOL-20: any other call says for how long it has been running. */}
            {saysItRuns && <RunningCallStatus since={toolCall.startedAt} received={receivedBytesOf(toolCall)} hasProgress={!!runningShellOutput(toolCall)} />}
            {/* A tool that asked something mid-work (the plan on a `Write`, an
                MCP elicitation) keeps its card, with the answer and the options
                it was chosen from underneath. */}
            {answer && <QuestionAnswerCard toolCallId={toolCall.id} asked={askedQuestions} response={answer} schema={toolCall.userInputSchema} />}
            </>
          )}
          <ToolDetailFetchStatus state={fetchState.state} error={fetchState.error} />
          {isWaiting && toolCall.askerGone && (
            <div data-testid={`question-asker-gone-${toolCall.id}`} className="mt-1.5 text-mini text-app-text-muted">{tr('chat.question.askerGone')}</div>
          )}
          {/* A shell shows its failure in its own red output; one cut before it
              printed anything has only the error to say why (CHAT-TOOL-10). */}
          {toolCall.error && status === 'error' && (detail.type !== 'shell' || !detail.output) && !questionEndedText && (
            <div className="mt-1.5">
              <div className="text-mini uppercase tracking-wide text-red-500 mb-0.5">Error</div>
              <pre data-testid="tool-call-error" className="text-mini font-mono text-red-500 whitespace-pre-wrap overflow-auto max-h-40 bg-red-500/5 rounded px-2 py-1.5">
                {toolCall.error}
              </pre>
            </div>
          )}
      </DisclosureBody>
      </FindToolIdContext.Provider>
    </div>
  );
});
