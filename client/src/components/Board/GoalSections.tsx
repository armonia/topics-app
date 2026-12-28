/**
 * The parts a version shares with the card of a task: what it has to reach, who
 * is on it now, what is done, the evidence of the deliveries and the history.
 * `GoalPanel` lays them out; the data is `goalDossier`.
 */
import '../../lib/i18n-board-words';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CircleCheck, Play, Send } from 'lucide-react';
import type { PlanTree } from '../../../../shared/plan';
import { useLocale, useT } from '../../hooks/useT';
import { getMediaUrl } from '../../lib/api';
import { req, type BoardTask } from '../../lib/board';
import { isVideoPath } from '../../lib/mediaKind';
import { timeAgo } from '../../lib/timeAgo';
import { Button, RowButton } from '../../ui/primitives/Button';
import { InlineTextArea } from '../Shared/InlineTextArea';
import { StatusIcon } from './atoms';
import type { OpenTask } from './constants';
import { goalBrief, type GoalBriefRow, type GoalDossier, type GoalEvent } from './goalDossier';
import type { Goal } from './goals';
import { SectionHeader } from './sectionAccordion';

// Two rows of thumbnails: the rest is one click away. The history is only the latest: the done cards are listed below it.
const EVIDENCE_PREVIEW = 6;
const HISTORY_LENGTH = 8;
// Seven areas of texts would push everything else out of sight.
const BRIEF_PREVIEW = 3;
const SECTION = 'border-b border-app-border px-3 py-2.5';

type BriefField = 'expectedResult' | 'completionCriteria';

/** The board's view of the plan leaves the texts out: they are read when a version is opened. */
export function useGoalBrief(goal: Pick<Goal, 'key' | 'projectId'>) {
  const { key, projectId } = goal;
  const [tree, setTree] = useState<PlanTree | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try {
      const next = await req<PlanTree>(`/plan?projectId=${encodeURIComponent(projectId)}`);
      setTree(next);
      setFailed(false);
    } catch { setFailed(true); }
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);
  const rows = useMemo(() => (tree ? goalBrief(tree, { key, projectId }) : null), [tree, key, projectId]);
  const save = async (milestoneId: string, field: BriefField, value: string): Promise<boolean> => {
    try {
      await req(`/plan/milestones/${milestoneId}`, { method: 'PATCH', body: JSON.stringify({ [field]: value || null }) });
      await load();
      return true;
    } catch { return false; }
  };
  return { rows, failed, load, save };
}

function BriefText({ row, field, label, placeholder, showArea, save }: {
  row: GoalBriefRow; field: BriefField; label: string; placeholder: string; showArea: boolean;
  save: (milestoneId: string, field: BriefField, value: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const text = row[field];
  return (
    <li data-testid="goal-brief-row" className="min-w-0">
      {showArea && <p className="px-1.5 text-compact text-app-text-secondary">{row.areaName}</p>}
      {editing ? (
        <InlineTextArea
          value={text ?? ''} draftKey={`milestone:${row.milestoneId}:${field}`} label={`${label}: ${row.areaName}`} placeholder={placeholder}
          onDone={(next) => { setEditing(false); return next === null ? undefined : save(row.milestoneId, field, next.trim()); }}
        />
      ) : (
        <RowButton
          onClick={() => setEditing(true)}
          className={`block whitespace-pre-wrap break-words rounded-sm px-1.5 py-0.5 text-body-lg leading-5 hover:bg-app-hover coarse:min-h-11 ${text ? 'text-app-text-heading' : 'text-app-text-muted'}`}
        >{text ?? placeholder}</RowButton>
      )}
    </li>
  );
}

/** «Finished when» and the expected result, area by area, written in place like a card's own. */
export function GoalBriefSection({ brief }: { brief: ReturnType<typeof useGoalBrief> }) {
  const tr = useT();
  const { rows, failed, load, save } = brief;
  const [all, setAll] = useState(false);
  if (failed && !rows) {
    return (
      <section className={SECTION} data-testid="goal-brief">
        <p role="alert" className="text-compact text-app-text">{tr('board.goal.briefFailed')}</p>
        <Button variant="outline" size="compact" className="mt-1 coarse:min-h-11" onClick={() => void load()}>{tr('board.goal.retry')}</Button>
      </section>
    );
  }
  // A version made only of cards with no area has no milestone to write on.
  if (!rows || rows.length === 0) return null;
  const owners = [...new Set(rows.flatMap((r) => r.owner?.trim() || []))];
  const block = (field: BriefField, label: string, placeholder: string) => (
    <div>
      <h3 className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">{label}</h3>
      <ul className="-mx-1.5 mt-1 space-y-1.5">
        {(all ? rows : rows.slice(0, BRIEF_PREVIEW)).map((row) => <BriefText key={row.milestoneId} row={row} field={field} label={label} placeholder={placeholder} showArea={rows.length > 1} save={save} />)}
      </ul>
    </div>
  );
  return (
    <section className={`${SECTION} space-y-3`} data-testid="goal-brief" aria-label={tr('board.goal.doneWhen')}>
      {block('completionCriteria', tr('board.goal.doneWhen'), tr('board.goal.doneWhenEmpty'))}
      {/* Seven areas with nothing written would be seven empty lines: asked once, on the first. */}
      {rows.some((r) => r.expectedResult) || rows.length === 1
        ? block('expectedResult', tr('board.goal.expected'), tr('board.goal.expectedEmpty'))
        : null}
      {!all && rows.length > BRIEF_PREVIEW && <MoreButton count={rows.length} onClick={() => setAll(true)} />}
      {owners.length > 0 && (
        <p data-testid="goal-owner" className="text-compact text-app-text-secondary">{tr('board.goal.owner')}: <span className="text-app-text">{owners.join(', ')}</span></p>
      )}
    </section>
  );
}

function TaskRow({ task, note, onOpenTask, icon }: { task: BoardTask; note?: string; onOpenTask: OpenTask; icon?: React.ReactNode }) {
  return (
    <li>
      <RowButton data-task-id={task.id} className="flex items-start gap-2 rounded-sm px-1.5 py-1.5 hover:bg-app-hover coarse:min-h-11" onClick={() => onOpenTask(task.id)}>
        {icon ?? <StatusIcon status={task.status} className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
        <span className="min-w-0 flex-1 break-words text-body-lg leading-5 text-app-text">{task.text}</span>
        {note && <span className="mt-0.5 shrink-0 text-compact text-app-text-secondary">{note}</span>}
      </RowButton>
    </li>
  );
}

function MoreButton({ count, onClick }: { count: number; onClick: () => void }) {
  const tr = useT();
  return <Button variant="ghost" size="compact" className="-ml-2.25 mt-1 coarse:min-h-11" onClick={onClick}>{tr('board.goal.showAllWaiting', { count })}</Button>;
}

const since = (iso: string | undefined, locale: string) => (iso ? timeAgo(Date.parse(iso), Date.now(), locale, 'short') : undefined);

/** Who is on it now: an agent at work, not a card that merely sits in «In progress». */
export function GoalWorkingSection({ working, onOpenTask }: { working: BoardTask[]; onOpenTask: OpenTask }) {
  const tr = useT();
  const locale = useLocale();
  return (
    <section className={SECTION} data-testid="goal-working" aria-label={tr('board.goal.working')}>
      <h3 className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">{tr('board.goal.working')} · {working.length}</h3>
      {working.length === 0
        ? <p className="mt-1 text-compact text-app-text-secondary">{tr('board.goal.workingNone')}</p>
        : <ul className="-mx-1.5 mt-1">{working.map((t) => <TaskRow key={t.id} task={t} note={since(t.inProgressAt, locale)} onOpenTask={onOpenTask} />)}</ul>}
    </section>
  );
}

export function GoalEvidenceSection({ evidence, onOpenTask }: { evidence: GoalDossier['evidence']; onOpenTask: OpenTask }) {
  const tr = useT();
  const [all, setAll] = useState(false);
  if (evidence.length === 0) return null;
  const shown = all ? evidence : evidence.slice(0, EVIDENCE_PREVIEW);
  return (
    <section className={SECTION} data-testid="goal-evidence" aria-label={tr('board.goal.evidence')}>
      <h3 className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">{tr('board.goal.evidence')} · {evidence.length}</h3>
      <ul className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2">
        {shown.map((t) => (
          <li key={t.id} className="min-w-0">
            <RowButton onClick={() => onOpenTask(t.id)} data-task-id={t.id} className="group block">
              <span className="relative block aspect-[16/10] overflow-hidden rounded-sm border border-app-border bg-app-inset">
                {isVideoPath(t.previewImage) ? <>
                  <video src={getMediaUrl(t.previewImage)} preload="metadata" muted playsInline aria-hidden="true" className="h-full w-full object-cover object-top" />
                  <span className="absolute inset-0 flex items-center justify-center"><Play className="h-5 w-5 rounded-full bg-black/60 p-1 text-white" aria-hidden="true" /></span>
                </> : <img src={getMediaUrl(t.previewImage)} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover object-top" />}
              </span>
              <span className="mt-1 line-clamp-2 break-words text-compact leading-4 text-app-text group-hover:text-app-text-heading">{t.text}</span>
            </RowButton>
          </li>
        ))}
      </ul>
      {!all && evidence.length > EVIDENCE_PREVIEW && <MoreButton count={evidence.length} onClick={() => setAll(true)} />}
    </section>
  );
}

const EVENT_ICON = { closed: CircleCheck, delivered: Send, started: Play } as const;

export function GoalHistorySection({ history, done, onOpenTask }: { history: GoalEvent[]; done: BoardTask[]; onOpenTask: OpenTask }) {
  const tr = useT();
  const locale = useLocale();
  const [doneOpen, setDoneOpen] = useState(false);
  return <>
    <section className={SECTION} data-testid="goal-history" aria-label={tr('board.goal.history')}>
      <h3 className="text-mini font-semibold uppercase tracking-wide text-app-text-muted">{tr('board.goal.history')}</h3>
      {history.length === 0 ? <p className="mt-1 text-compact text-app-text-secondary">{tr('board.goal.historyNone')}</p> : (
        <ul className="-mx-1.5 mt-1">
          {history.slice(0, HISTORY_LENGTH).map((e) => {
            const Icon = EVENT_ICON[e.kind];
            return (
              <TaskRow
                key={e.task.id} task={e.task} onOpenTask={onOpenTask}
                note={`${tr(`board.goal.event.${e.kind}`)} ${since(e.at, locale) ?? ''}`}
                icon={<Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-app-text-secondary" aria-hidden="true" />}
              />
            );
          })}
        </ul>
      )}
    </section>
    {done.length > 0 && (
      <section className={SECTION} aria-label={tr('board.goal.doneCards')}>
        <SectionHeader open={doneOpen} onToggle={() => setDoneOpen((v) => !v)} label={tr('board.goal.doneCards')} suffix={String(done.length)} testId="goal-done-toggle" />
        {doneOpen && <ul className="-mx-1.5 mt-1" data-testid="goal-done">{done.map((t) => <TaskRow key={t.id} task={t} note={since(t.completedAt, locale)} onOpenTask={onOpenTask} />)}</ul>}
      </section>
    )}
  </>;
}
