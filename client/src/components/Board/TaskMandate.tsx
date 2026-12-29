/**
 * WHAT THE CARD ASKS, at the head of its conversation: «Done when» and the description.
 *
 * Both used to sit behind «more», in a box 30% of the screen tall: a card opened with zero lines of what it asks. Here
 * they are read with no gesture, and they stay on top while the thread runs under them, because a thread opens at its
 * tail. A long description shows its first lines and says how much there is: whole, it would push the conversation off
 * the screen. Written by touching them, as before.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { useActiveLocale, useT } from '../../hooks/useT';
import { canDecideReview } from '../../../../shared/board';
import type { BoardTask, UpdateTaskBody } from '../../lib/board';
import { Button } from '../../ui/primitives/Button';
import { ChatMarkdown } from '../ChatMarkdown';
import { InlineTextArea } from '../Shared/InlineTextArea';
import { COMPACT_MD_CLS } from './constants';
import { fmtCount } from './format';
import '../../lib/i18n-card-words';

type Save = (patch: UpdateTaskBody) => Promise<boolean>;
type Editing = 'bar' | 'description' | null;

const TEXT = 'cursor-text break-words rounded-sm text-compact leading-5 text-app-text hover:bg-app-hover';
const LABEL = 'text-compact leading-4 text-app-text-muted';
// Its words start on the column of the text above: the button's own padding goes outside.
const COMMAND = '-ml-2.25 coarse:h-11';

export function TaskMandate({ task, saveField, still }: {
  task: BoardTask;
  saveField: Save;
  /** The head has a panel open, or the delivery leads: the mandate scrolls away with the rest. */
  still: boolean;
}) {
  const tr = useT();
  const locale = useActiveLocale();
  const [editing, setEditing] = useState<Editing>(null);
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  const [roomy, setRoomy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // It stays on top only where the thread keeps most of the column: on a phone with a review open it would cover the question.
  useLayoutEffect(() => {
    const el = rootRef.current;
    const scroller = el?.closest<HTMLElement>('[data-testid="task-conversation-scroll"]');
    if (!el || !scroller) return;
    const measure = () => setRoomy(scroller.clientHeight - parseFloat(getComputedStyle(scroller).paddingBottom) >= el.offsetHeight * 2.5);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || whole) return;
    const measure = () => setCut(el.scrollHeight - el.clientHeight > 2);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [whole, editing, task.description]);

  // Nobody is going to work a closed card: it is not asked for what it lacks.
  const open = !task.archived && task.status !== 'done';
  // Beside the buttons that decide it already reads, and is written, there.
  const barInDock = canDecideReview(task) && !!task.bar;
  const showBar = !barInDock && (!!task.bar || open);
  const showDescription = !!task.description || open;
  if (!showBar && !showDescription) return null;
  const sticky = roomy && !still && !whole && editing === null;
  return (
    <div
      ref={rootRef} data-testid="task-mandate"
      // `-top-3`: a sticky box stops at the scroller's padding, and the words would run through that strip above it.
      className={`-mx-3 -mt-3 space-y-1.5 border-b border-app-border-subtle bg-surface px-3 py-2 ${sticky ? 'sticky -top-3 z-10' : ''}`}
    >
      {showBar && <BarLine task={task} saveField={saveField} editing={editing === 'bar'} onEditing={(on) => setEditing(on ? 'bar' : null)} />}
      {showDescription && (editing === 'description' ? (
        <InlineTextArea
          value={task.description ?? ''}
          draftKey={`task:${task.id}:description`}
          onDone={(next) => { setEditing(null); return next === null ? undefined : saveField({ description: next || null }); }}
          label={tr('board.task.descLabel')}
          placeholder={tr('board.task.descPlaceholder')}
        />
      ) : task.description ? (
        <div data-testid="task-desc">
          <div className={LABEL}>{tr('board.task.descLabel')}</div>
          <div
            ref={bodyRef} data-testid="task-desc-body" title={tr('board.task.editDescTitle')}
            onClick={() => setEditing('description')}
            className={`${TEXT} ${COMPACT_MD_CLS} ${whole ? '' : `max-h-20 overflow-hidden ${cut ? '[mask-image:linear-gradient(to_bottom,#000_3.25rem,transparent)]' : ''}`}`}
          ><ChatMarkdown components={{}}>{task.description}</ChatMarkdown></div>
          {(cut || whole) && (
            <Button variant="ghost" size="compact" testId="task-desc-more" expanded={whole} onClick={() => setWhole((v) => !v)} className={COMMAND}>
              {whole ? tr('board.task.descLess') : `${tr('board.task.descMore')} · ${tr('board.task.descChars', { n: fmtCount(task.description.length, locale) })}`}
            </Button>
          )}
        </div>
      ) : <Button variant="ghost" size="compact" onClick={() => setEditing('description')} className={COMMAND}>{tr('board.task.addDesc')}</Button>)}
    </div>
  );
}

/**
 * How one sees that the card is done (`tasks.bar`). Never folded: its END is usually the part that says what has to
 * come out. Plain text and not Markdown on purpose: it is often a command, where `*` and `_` have to be run as written.
 */
export function BarLine({ task, saveField, editing, onEditing, testId = 'task-bar' }: {
  task: BoardTask; saveField: Save; editing: boolean; onEditing: (on: boolean) => void; testId?: string;
}) {
  const tr = useT();
  if (editing) return (
    <div data-testid={testId}>
      <InlineTextArea
        value={task.bar ?? ''}
        draftKey={`task:${task.id}:bar`}
        onDone={(next) => { onEditing(false); return next === null ? undefined : saveField({ bar: next || null }); }}
        label={tr('board.task.barLabel')}
        placeholder={tr('board.task.barPlaceholder')}
      />
    </div>
  );
  if (!task.bar) return (
    <div data-testid={testId}><Button variant="ghost" size="compact" testId="task-bar-missing" onClick={() => onEditing(true)} className={COMMAND}>{tr('board.task.addBar')}</Button></div>
  );
  return (
    <div data-testid={testId}>
      <div className={LABEL}>{tr('board.task.barLabel')}</div>
      <div data-testid="task-bar-body" onClick={() => onEditing(true)} title={tr('board.task.editBarTitle')} className={`${TEXT} whitespace-pre-wrap`}>{task.bar}</div>
    </div>
  );
}
