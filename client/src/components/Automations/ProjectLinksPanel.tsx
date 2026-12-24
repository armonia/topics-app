/**
 * The jobs and the channels that sit under no project. One line says how many
 * already name theirs; opened, it lists the proposals, ticked, and below them
 * the rest to place by hand. Nothing is written before the button that says how
 * many, and a toast takes it back.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CalendarClock, ChevronDown, ChevronRight, FolderInput, MessagesSquare, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import { linksToConfirm, pickOf, projectLinksApi, splitSubjects, subjectKey, type Picks, type ProjectLinkRef, type ProjectLinkSubject, type ProjectLinksView } from '../../lib/projectLinks';
import { Select } from '../Shared/Select';
import { useToast } from '../Shared/Toast';
import { Button, IconButton } from '../../ui/primitives/Button';
import { Checkbox } from '../../ui/primitives/Field';
import { BOX, type Tr } from './automationsUi';

const UNDO_MS = 10_000;

/** «36 automazioni e 12 canali», leaving out what is zero. */
function countWords(subjects: ProjectLinkSubject[], tr: Tr): string {
  const channels = subjects.filter((subject) => subject.kind === 'channel').length;
  const jobs = subjects.length - channels;
  const parts = [
    jobs > 0 ? tr(jobs === 1 ? 'pl.jobsOne' : 'pl.jobs', { n: jobs }) : '',
    channels > 0 ? tr(channels === 1 ? 'pl.channelsOne' : 'pl.channels', { n: channels }) : '',
  ].filter(Boolean);
  return parts.join(` ${tr('pl.and')} `);
}

export interface ProjectLinksData { view: ProjectLinksView | null; read(): Promise<void>; proposals: number; /** Nothing is proposed, yet something has no project: it is placed by hand. */ byHand: boolean }

/** What has no project yet. `kind` keeps to the channels, on their own page. */
export function useProjectLinks(kind?: ProjectLinkSubject['kind']): ProjectLinksData {
  const [view, setView] = useState<ProjectLinksView | null>(null);
  const alive = useRef(true);
  const read = useCallback(async () => {
    try {
      const next = await projectLinksApi.read();
      if (alive.current) setView(kind ? { ...next, subjects: next.subjects.filter((subject) => subject.kind === kind) } : next);
    } catch { /* an older server or a dropped line: the view goes on without this part */ }
  }, [kind]);
  useEffect(() => {
    alive.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- first read on mount: the state is set after the fetch resolves
    void read();
    return () => { alive.current = false; };
  }, [read]);
  const some = !!view && view.subjects.length > 0 && view.projects.length > 0;
  const proposals = some ? view.subjects.filter((subject) => subject.suggestion).length : 0;
  return { view: some ? view : null, read, proposals, byHand: some && proposals === 0 };
}

/** `inGroup`: opened from the «No project» group, whose heading already says how many. */
export function ProjectLinksPanel({ links, query, inGroup = false, onLinked }: { links: ProjectLinksData; query: string; inGroup?: boolean; onLinked(): void }) {
  const tr = useT();
  const toast = useToast();
  const { view, read } = links;
  const [open, setOpen] = useState(false);
  const [restOpen, setRestOpen] = useState(false);
  const [picks, setPicks] = useState<Picks>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!view) return null;
  const shown = inGroup || open;
  const everyProposal = view.subjects.filter((subject) => subject.suggestion);
  const { proposed, rest } = splitSubjects(view, query);
  const showRest = restOpen || proposed.length === 0;
  const onScreen = showRest ? [...proposed, ...rest] : proposed;
  const ready = linksToConfirm(onScreen, picks);

  const after = async () => { await read(); onLinked(); };
  const takeBack = (answer: { undo: ProjectLinkRef[] } | { reconsider: ProjectLinkRef[] }) => {
    void projectLinksApi.answer(answer).then(after).catch((cause: Error) => toast.error(cause.message));
  };
  const send = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (cause) { setError((cause as Error).message); }
    await after();
    setBusy(false);
  };
  const confirm = () => send(async () => {
    const { linked, skipped } = await projectLinksApi.answer({ link: ready });
    setPicks({});
    const said = tr(linked.length === 1 ? 'pl.doneOne' : 'pl.done', { n: linked.length });
    const left = skipped.length > 0 ? ` ${tr('pl.skipped', { n: skipped.length })}` : '';
    toast.success(said + left, UNDO_MS, linked.length > 0 ? { label: tr('pl.undo'), onClick: () => takeBack({ undo: linked }) } : undefined);
  });
  const refuse = (subject: ProjectLinkSubject) => send(async () => {
    const refs = [{ kind: subject.kind, id: subject.id, projectId: subject.suggestion!.projectId }];
    await projectLinksApi.answer({ refuse: refs });
    toast.info(tr('pl.refused', { name: subject.name }), UNDO_MS, { label: tr('pl.undo'), onClick: () => takeBack({ reconsider: refs }) });
  });

  const row = (subject: ProjectLinkSubject) => (
    <SubjectRow
      key={subjectKey(subject)}
      subject={subject}
      pick={pickOf(subject, picks)}
      projects={view.projects}
      onPick={(pick) => setPicks((all) => ({ ...all, [subjectKey(subject)]: pick }))}
      onRefuse={subject.suggestion ? () => { void refuse(subject); } : undefined}
    />
  );
  const summary = everyProposal.length > 0
    ? tr(everyProposal.length === 1 ? 'pl.summaryOne' : 'pl.summary', { what: countWords(everyProposal, tr) })
    : tr('pl.summaryRest', { what: countWords(view.subjects, tr) });

  return (
    <div data-testid="project-links" className={`mb-3 ${BOX}`}>
      {!inGroup && <div className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 py-1.5 pl-3 pr-1.5">
        <FolderInput size={14} className={`flex-none ${everyProposal.length > 0 ? 'text-primary' : 'text-app-text-muted'}`} aria-hidden="true" />
        <span className="min-w-0 flex-1 basis-40 text-compact text-app-text-secondary" data-testid="pl-summary">{summary}</span>
        <Button size="compact" className="coarse:min-h-11" expanded={open} testId="pl-open" onClick={() => setOpen((v) => !v)}>
          {tr(open ? 'pl.close' : everyProposal.length > 0 ? 'pl.review' : 'pl.choose')}
        </Button>
      </div>}
      {shown && (
        <div className={inGroup ? undefined : 'border-t border-app-border-subtle'} role="group" aria-label={tr('pl.title')}>
          {proposed.length > 0 && <ul className="m-0 list-none p-0" data-testid="pl-proposed">{proposed.map(row)}</ul>}
          {proposed.length > 0 && rest.length > 0 && (
            <div className="border-b border-app-border-subtle px-1 py-1">
              <Button variant="ghost" size="compact" icon={restOpen ? ChevronDown : ChevronRight} expanded={restOpen} testId="pl-rest-toggle" className="h-auto! min-h-7 w-full justify-start whitespace-normal! py-1 text-left coarse:min-h-11" onClick={() => setRestOpen((v) => !v)}>
                {tr('pl.rest', { what: countWords(rest, tr) })}
              </Button>
            </div>
          )}
          {showRest && rest.length > 0 && <ul className="m-0 list-none p-0" data-testid="pl-rest">{rest.map(row)}</ul>}
          {onScreen.length === 0 && <p className="m-0 px-3 py-2 text-compact text-app-text-secondary">{tr('auto.emptyQuery', { q: query.trim() })}</p>}
          {error && <p role="alert" className="m-0 px-3 pt-2 text-mini text-red-600 dark:text-red-400" data-testid="pl-error">{error}</p>}
          <div data-testid="pl-foot" className="sticky bottom-0 flex items-center justify-end gap-2 border-t border-app-border-subtle bg-surface px-3 py-2">
            <Button variant="primary" className="coarse:min-h-11" testId="pl-confirm" onClick={busy || ready.length === 0 ? false : () => { void confirm(); }}>
              {ready.length === 0 ? tr('pl.confirmNone') : tr(ready.length === 1 ? 'pl.confirmOne' : 'pl.confirm', { n: ready.length })}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function SubjectRow({ subject, pick, projects, onPick, onRefuse }: {
  subject: ProjectLinkSubject;
  pick: { projectId: string; on: boolean };
  projects: ProjectLinksView['projects'];
  onPick(pick: { projectId: string; on: boolean }): void;
  onRefuse?: () => void;
}) {
  const tr = useT();
  const Icon = subject.kind === 'job' ? CalendarClock : Object.entries(CHANNEL_MARKS).find(([name]) => name.toLowerCase() === subject.service)?.[1] ?? MessagesSquare;
  const why = [
    subject.suggestion ? tr(`pl.reason.${subject.suggestion.reason}`) : tr(`pl.kind.${subject.kind}`),
    subject.enabled ? '' : tr('pl.off'),
    subject.movesRun ? tr('pl.movesRun') : '',
  ].filter(Boolean).join(' · ');
  return (
    <li data-testid="pl-row" data-kind={subject.kind} data-subject={subject.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-app-border-subtle px-3 py-1.5">
      <span className="flex-none" data-testid="pl-tick"><Checkbox checked={pick.on && !!pick.projectId} disabled={!pick.projectId} title={subject.name} onChange={(on) => onPick({ ...pick, on })} /></span>
      <Icon size={14} className="flex-none text-app-text-tertiary" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-40">
        <div data-testid="pl-name" className="break-words text-compact text-app-text">{subject.name}</div>
        <div className="text-mini text-app-text-muted">{why}</div>
      </div>
      <span className="flex items-center gap-1 @max-2xl:w-full @max-2xl:pl-6.5">
        <Select
          value={pick.projectId}
          options={projects.map((project) => ({ value: project.id, label: project.name }))}
          placeholder={tr('pl.pick')}
          ariaLabel={tr('pl.projectOf', { name: subject.name })}
          testId="pl-project"
          className="w-48 @max-2xl:w-auto @max-2xl:flex-1"
          onChange={(projectId) => onPick({ projectId, on: true })}
        />
        {onRefuse
          ? <span data-testid="pl-refuse"><IconButton icon={X} label={tr('pl.refuse', { name: subject.name })} className="coarse:h-11 coarse:w-11" onClick={onRefuse} /></span>
          : <span className="w-7 flex-none @max-2xl:hidden" aria-hidden="true" />}
      </span>
    </li>
  );
}
