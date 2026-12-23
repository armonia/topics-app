/**
 * ONE CLOSED ROW FOR THE WORK OF A TURN, in the chat of a board task.
 *
 * The transcript of a task is read by someone who has to approve it, and what
 * they need is the words: what the agent says, asks and delivers. The proof of
 * the work (tool runs, sub-agents, checks) is what makes that page long. Here
 * the whole stretch collapses into one line that says how much happened, and
 * opens onto exactly the rows that were there before: nothing is dropped, and
 * the click gets everything back.
 *
 * It exists ONLY inside a task session (`TaskWorkFoldContext`, fed by the topic
 * index): a normal conversation renders as it always has.
 *
 * Which messages fold, and which never do, is decided by `taskWorkFold.ts` and
 * proven there.
 */
import { useContext, useId, useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, FileDiff, Users, Workflow, X } from 'lucide-react';
import { useT, useLocale } from '../../hooks/useT';
import type { ChatMessage, ToolCall } from '../../types';
import { formatDurationMs, formatToolCounts, isWhollyFailed } from './toolGrouping';
import { useDisclosureToggle } from './transcriptDisclosure';
import { DisclosureBody } from './DisclosureBody';
import { baseName, summarizeTools, summarizeWork } from './taskWorkFold';
import { CHAT_STRIP_NEUTRAL } from '../../lib/chatStripStyles';
import { BrowserMarkerChip } from './BrowserOpenMarker';
import { TurnHeaderContext } from './turnHeaderContext';
import { useFindFocusInFold } from '../../state/chatFindFocus';

/** Up to this many file names spell themselves out; past it, a count. */
const FILES_SPELLED = 2;

/**
 * Which folds the person opened, by message id, kept outside the component: the
 * bubble can remount right after the click (full tool output read, turn data
 * refreshed), and a state kept inside it came back closed (CHAT-USAB-09).
 */
const openedFolds = new Set<string>();

export function TaskWorkAccordion({ msg, tools, children, label, testId = 'task-work-accordion', messageId, foldedTexts }: {
  /** The message whose work folds (the board task's per-message fold)... */
  msg?: ChatMessage;
  /** ...or the calls themselves (a finished turn's work, `turnFold.ts`). */
  tools?: ToolCall[];
  children: ReactNode;
  label?: string;
  testId?: string;
  /** With `tools`: the message the turn belongs to, for the chat find bar. */
  messageId?: string;
  /** With `tools`: the text and reasoning folded with them. */
  foldedTexts?: readonly string[];
}) {
  const tr = useT();
  const locale = useLocale();
  // A finished turn draws one row per run of calls: each keeps its own state.
  const foldKey = (msg?.id ?? messageId) ? `${msg?.id ?? messageId}:${testId}:${tools?.[0]?.id ?? ''}` : undefined;
  const [open, setOpenState] = useState(() => (foldKey ? openedFolds.has(foldKey) : false));
  const setOpen = (next: boolean | ((v: boolean) => boolean)) => {
    setOpenState((v) => {
      const value = typeof next === 'function' ? next(v) : next;
      if (foldKey) { if (value) openedFolds.add(foldKey); else openedFolds.delete(foldKey); }
      return value;
    });
  };
  // The chat find bar landed on a result inside the fold (CHAT-FIND-02): it
  // opens on that edge, as the rows inside do, and stays open.
  const findSeq = useFindFocusInFold({
    messageId: msg?.id ?? messageId,
    toolCallIds: (tools ?? msg?.toolCalls ?? []).map((t) => t.id),
    texts: msg ? undefined : (foldedTexts ?? []),
  });
  const [seenFindSeq, setSeenFindSeq] = useState(0);
  if (findSeq !== 0 && findSeq !== seenFindSeq) {
    setSeenFindSeq(findSeq);
    setOpen(true);
  }
  const header = useContext(TurnHeaderContext);
  const disclose = useDisclosureToggle();
  const bodyId = useId();
  const summary = useMemo(() => (tools ? summarizeTools(tools) : summarizeWork(msg ? [msg] : [])), [msg, tools]);

  const total = summary.total;
  const failed = isWhollyFailed(summary);
  // Reasoning with no action at all still deserves a row: it is a turn that
  // thought and said nothing, and hiding it entirely would lose the turn.
  const workTitle = total > 0
    ? tr(total === 1 ? 'chat.taskWork.action' : 'chat.taskWork.actions', { n: String(total) })
    : tr('chat.taskWork.reasoning');
  const files = summary.files.length <= FILES_SPELLED
    ? summary.files.map(baseName).join(', ')
    : tr('chat.taskWork.files', { n: String(summary.files.length) });

  return (
    <div
      data-testid={testId}
      data-open={open ? 'true' : 'false'}
      data-actions={String(total)}
      className="my-0.5 text-compact"
    >
      {/* The pages opened in the stretch sit on the same line as chips
          (CHAT-BROWSER-01): commands of their own, so beside the toggle and
          not inside it, a button in a button being invalid HTML. */}
      <div className={label
        // Board task: a light line, no frame (same look as the sub-agent row).
        ? 'flex items-center gap-1 pr-1'
        : 'flex items-center gap-1 rounded border border-app-border/60 bg-app-bg-secondary/40 pr-1 transition-colors hover:bg-app-bg-secondary/80'}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={(e) => { disclose(e.currentTarget); setOpen((v) => !v); }}
        title={tr('chat.taskWork.summaryTitle')}
        data-testid="task-work-summary"
        className={`min-w-0 flex-1 ${label ? 'px-0 py-0.5' : 'px-2 py-1'} text-left text-app-text-secondary transition-colors hover:text-app-text coarse:min-h-11`}
      >
        <span className="flex items-center gap-2">
          <span className="flex-shrink-0 inline-flex">
            {open
              ? <ChevronDown size={12} className="text-app-text-muted" />
              : <ChevronRight size={12} className="text-app-text-muted" />}
          </span>
          <Workflow size={13} className="flex-shrink-0 text-app-text-muted" />
          <span
            data-testid="task-work-title"
            className={`flex-shrink-0 font-medium ${failed ? 'text-red-500' : 'text-app-text'}`}
          >
            {label ?? workTitle}
          </span>
          {label && total > 0 && <span className="text-mini text-app-text-muted">{workTitle}</span>}
          {summary.errors > 0 && (
            <span
              data-testid="task-work-errors"
              className="flex-shrink-0 inline-flex items-center gap-0.5 tabular-nums text-mini text-red-500"
            >
              <X size={11} /> {tr('chat.taskWork.failed', { n: String(summary.errors) })}
            </span>
          )}
          {!label && summary.subAgents > 0 && (
            <span
              data-testid="task-work-subagents"
              className="flex-shrink-0 inline-flex items-center gap-0.5 text-mini text-app-text-muted"
            >
              <Users size={11} /> {summary.subAgents}
            </span>
          )}
          {!label && header?.agent && (
            <span data-testid="turn-agent" className="flex-shrink-0 text-mini text-app-text-secondary">{header.agent}</span>
          )}
          {!label && header?.model && (
            <span data-testid="turn-model" title={header.model} className="min-w-0 truncate whitespace-nowrap text-mini text-app-text-muted">{header.model}</span>
          )}
          {!label && <span className="min-w-0 flex-1 truncate text-mini text-app-text-muted">
            {formatToolCounts(summary.counts, tr)}
          </span>}
          {!label && files && (
            <span
              data-testid="task-work-files"
              className="hidden flex-shrink-0 items-center gap-1 text-mini text-app-text-muted sm:inline-flex"
            >
              <FileDiff size={11} /> {files}
            </span>
          )}
          {!label && (header?.durationMs ?? summary.durationMs) !== undefined && (
            <span
              data-testid="task-work-duration"
              className="flex-shrink-0 tabular-nums text-mini text-app-text-muted"
            >
              {header?.durationMs !== undefined
                ? formatDurationMs(header.durationMs, locale)
                : tr('chat.meta.inTools', { duration: formatDurationMs(summary.durationMs!, locale) })}
            </span>
          )}
          {!label && header && (
            <span data-testid="turn-outcome" data-failed={header.failed ? 'true' : 'false'} className="flex-shrink-0 inline-flex">
              {header.failed ? <X size={11} className="text-red-500" aria-label={tr('tool.failed')} /> : <Check size={11} className="text-green-500" aria-label={tr('chat.turnOutcome.ok')} />}
            </span>
          )}
        </span>
      </button>
      {summary.browsers.map((m) => <BrowserMarkerChip key={m.id} marker={m} />)}
      </div>
      {/* Open: the same rows as always, indented under the line that summed
          them up. Mounted only when open (or closing), so a closed transcript
          does not pay for the tool bodies it is not showing. Under a finger the
          rows keep a hairline gap, or the touch areas of two of them overlap. */}
      <DisclosureBody open={open} id={bodyId} testId="task-work-body" className="ml-2.25 mt-0.5 border-l border-app-border/50 pl-3 coarse:space-y-0.25">
        {label
          // «Session details» of a board task opens onto the steps as ONE strip
          // (a single soft band, rows flat inside), not a stack of boxed tool cards.
          ? <div data-testid="session-steps-strip" className={`${CHAT_STRIP_NEUTRAL} mx-0 px-1 py-0.5 coarse:space-y-0.25 [&_[data-testid^=tool-call-row-]]:rounded-none [&_[data-testid^=tool-call-row-]]:border-0 [&_[data-testid^=tool-call-row-]]:bg-transparent [&_[data-testid^=tool-call-row-]]:shadow-none`}>{children}</div>
          : children}
      </DisclosureBody>
    </div>
  );
}
