/**
 * AGENTS AND JOBS, the level of System (hub-smistamento, HUBBR-13).
 *
 * Who works, in one list with three filters: running, waiting, finished. The
 * sessions of Topics are the rows the card's badge counts (they lived under
 * Performance until this level took them: "who is running" has its own door
 * now, "what it costs" stays there). With the usage hub, the same list adds
 * the Claude proxy's sessions that run outside Topics, the hub's queue of
 * delegated jobs (in line, held by a quota, done or failed, and the one you
 * take out of the line) and the workflows with the bar of their phases, and
 * what the hub sees at work outside Topics: Claude Code elsewhere, Codex,
 * Muse, the sub-agents and the live workflows, each with its project's icon,
 * its tokens and its share of the week. A session of the proxy says the tool
 * it runs, its account, since when it waits for input, and opens on its
 * timeline (the summaries, never the prompts); two sessions editing one file
 * raise a band. What waits on you comes first and says what it asks: the
 * chat's question, the workflow's gate. The cards of the Board are not listed
 * again: the night's cards stay on the Board, and the footer says so, with
 * the way to Automazioni > Calendario.
 *
 * Loaded as its own chunk when the level opens; its strings come with it.
 * The reads poll every 15 s while the level is open and the window visible.
 * With the hub silent, a band says since when, the hub's last answer stays
 * on screen, and the retry reads again. On the phone the level is the one
 * sheet in sight, with its own way back to its parent and its own close.
 */
import { type ReactNode } from 'react';
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, CloudOff, Route, SquareKanban, X } from 'lucide-react';
import { useLocale, useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { AgentMeter } from '../Board/WorkMeter';
import { openAutomation, openAutomationsCalendar } from '../../state/automationTarget';
import { JobProjectIcon } from './JobProjectIcon';
import { jobRowTitle, openJobRow } from './jobRowWords';
import { menuRowClass } from './menuRow';
import { Segmented } from '../Shared/Segmented';
import { Button } from '../../ui/primitives/Button';
import { useCloseLevel } from '../Shared/levelClose';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { STATUS_CHIP, STATUS_DOT, STATUS_INK } from '../../lib/statusVisual';
import { SparkLoader } from '../Layout/StreamingIndicator';
import type { JobRow, JobSection } from '../../lib/agentsJobs';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import {
  FILTERS, SECTION_TEXT, SOURCE_KIND, STEP_FILL, TODAY_VISIBLE,
  leadOf, metaOf, rightOf, rowTestId, useJobRowMenu, type Tr,
} from './agentsJobsWords';
import { PendingWords } from './PendingWords';
import { useAgentsJobsList } from './useAgentsJobsList';

export interface AgentsJobsLevelProps {
  /** Closes the menu: a row that opens a pane leaves it. */
  onNavigate?: () => void;
}

export function AgentsJobsLevel({ onNavigate }: AgentsJobsLevelProps) {
  const tr = useT();
  const locale = useLocale();
  const { isMobile } = useMobile();
  const {
    view, hub, hubPresent, now, clock, quotaOf, filter, setChosen, sections, hubDown, downFor,
    withdraw, failedWithdraw, showAllToday, setShowAllToday, timelineOpen, setTimelineOpen,
  } = useAgentsJobsList();
  const closeLevel = useCloseLevel();
  const freshness = hubPresent && (
    <span data-testid="agents-jobs-freshness" className="flex items-center gap-1.5 text-mini text-app-text-secondary">
      <span className={`h-1.5 w-1.5 rounded-full ${hubDown ? STATUS_DOT.wait : STATUS_DOT.ok}`} />
      {hub.state === 'reading' ? tr('agentsJobs.reading') : hubDown ? tr('agentsJobs.hubDownFor', { t: downFor }) : tr('agentsJobs.updated')}
    </span>
  );

  return (
    <div data-testid="agents-jobs-level" data-filter={filter} className="flex min-w-0 flex-col">
      {isMobile ? (
        // The phone: one sheet in sight, the way back to its parent and the close of the whole menu.
        <>
          <div className="relative flex h-11 items-center px-1">
            <button type="button" data-testid="agents-jobs-back" onClick={closeLevel} className="flex h-11 items-center gap-0.5 px-2 text-body-lg text-primary">
              <ChevronLeft size={18} aria-hidden="true" />{tr('system.row')}
            </button>
            <span className="pointer-events-none absolute inset-x-0 text-center text-body-lg font-semibold text-app-text">{tr('agentsJobs.open')}</span>
            <button type="button" data-testid="agents-jobs-close" aria-label={tr('agentsJobs.close')} onClick={() => onNavigate?.()} className="ml-auto grid h-11 w-11 place-items-center text-app-text-secondary">
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <div className="flex justify-center pb-2">{freshness}</div>
        </>
      ) : freshness && (
        // No title here: the row that opened this level says it, right beside.
        <div className={`flex justify-end ${PAD} pt-2`}>{freshness}</div>
      )}

      <Segmented
        value={filter}
        options={FILTERS.map((f) => ({
          value: f,
          label: tr(`agentsJobs.filter.${f}`),
          count: view.counts[f],
          countClassName: f === 'waiting' && view.decide > 0 ? STATUS_INK.wait : undefined,
        }))}
        onChange={(f) => { setChosen(f); setShowAllToday(false); }}
        ariaLabel={tr('agentsJobs.open')}
        testId="agents-jobs-filter"
        className="mx-3 mb-1.5 mt-2"
      />

      <div className="min-h-0 flex-1 overflow-y-auto pb-1">
        {filter === 'running' && view.decide > 0 && (
          <div data-testid="agents-jobs-band" className={`mx-3 mb-1 flex items-center gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-compact`}>
            <span className={`h-1.5 w-1.5 flex-none rounded-full ${STATUS_DOT.wait}`} />
            <span className="flex-1 font-semibold text-app-text">{view.decide === 1 ? tr('agentsJobs.bandOne') : tr('agentsJobs.band', { n: view.decide })}</span>
            <button type="button" className="inline-flex items-center gap-0.5 text-primary hover:underline" onClick={() => setChosen('waiting')}>
              {tr('agentsJobs.filter.waiting')}<ChevronRight size={12} aria-hidden="true" />
            </button>
          </div>
        )}
        {filter === 'running' && view.conflicts.map((c) => (
          // Two sessions editing one file: the proxy's warning, as the hub's sessions page raised it.
          <div key={c.path} data-testid="agents-jobs-conflict" title={c.path} className={`mx-3 mb-1 flex items-center gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-compact`}>
            <AlertTriangle size={12} className={`flex-none ${WARNING_TEXT}`} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-app-text">{tr('agentsJobs.conflict', { n: c.count, file: c.file })}</span>
          </div>
        ))}
        {hubPresent && hub.state === 'ok' && filter !== 'waiting' && view.proxyState !== 'ok' && (
          <div data-testid="agents-jobs-proxy-state" className={`flex items-center gap-2 ${PAD} py-1.5 text-mini text-app-text-secondary`}>
            <Route size={12} className="flex-none" aria-hidden="true" />
            <span className="flex-1">{tr(view.proxyState === 'monitorOff' ? 'agentsJobs.proxyMonitorOff' : 'agentsJobs.proxySilent')}</span>
          </div>
        )}
        {hubDown && (
          <div data-testid="agents-jobs-hub-down" className={`flex items-center gap-2 ${PAD} py-1.5 text-mini ${WARNING_TEXT}`}>
            <CloudOff size={12} className="flex-none" aria-hidden="true" />
            <span className="flex-1">{hub.okAt !== null ? tr('agentsJobs.hubDownSince', { t: downFor, time: clock(hub.okAt) }) : tr('agentsJobs.hubDown')}</span>
            <button type="button" className="text-primary hover:underline" onClick={hub.reread}>{tr('agentsJobs.retry')}</button>
          </div>
        )}
        {sections.length === 0 && (
          <div data-testid="agents-jobs-empty" className={`${PAD} py-3 text-mini text-app-text-secondary`}>{tr(`agentsJobs.empty.${filter}`)}</div>
        )}
        {sections.map((s) => (
          <Section
            key={s.id}
            section={s}
            tr={tr}
            limit={s.id === 'today' && !showAllToday ? TODAY_VISIBLE : null}
            onMore={() => setShowAllToday(true)}
            renderRow={(row) => (
              <Row
                key={row.key}
                row={row}
                tr={tr}
                isMobile={isMobile}
                meta={metaOf(tr, row, locale, now, quotaOf)}
                right={rightOf(tr, row, clock, now)}
                onAutomation={row.automationKey ? () => { onNavigate?.(); openAutomation(row.automationKey!); } : undefined}
                timelineOpen={timelineOpen === row.key}
                onTimeline={row.timeline?.length ? () => setTimelineOpen(timelineOpen === row.key ? null : row.key) : undefined}
                failedWithdraw={row.cancelId !== undefined && failedWithdraw === row.cancelId}
                onOpen={row.target ? () => openJobRow(row, onNavigate) : undefined}
                onWithdraw={row.cancelId ? () => { void withdraw(row.cancelId!); } : undefined}
              />
            )}
          />
        ))}
      </div>

      <div className={`flex min-w-0 items-center gap-1.5 border-t border-app-border ${PAD} ${isMobile ? 'py-2.5 text-body' : 'py-2 text-mini'} text-app-text-secondary`}>
        <SquareKanban size={12} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {tr(isMobile ? 'agentsJobs.footer.short' : 'agentsJobs.footer')}{' '}
          <button
            type="button"
            data-testid="agents-jobs-board"
            className="text-primary hover:underline"
            onClick={() => { onNavigate?.(); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'board' } })); }}
          >
            {tr('agentsJobs.footer.board')}
          </button>
          {hubPresent && (
            <>
              {' · '}{tr(isMobile ? 'agentsJobs.footer.calendarShort' : 'agentsJobs.footer.calendar')}{' '}
              {/* Topics' own Automazioni, on its Calendar tab: the dated reminders and the jobs that end. */}
              <button
                type="button"
                data-testid="agents-jobs-automations"
                className="text-primary hover:underline"
                onClick={() => { onNavigate?.(); openAutomationsCalendar(); }}
              >
                {tr('agentsJobs.footer.automations')}
              </button>
            </>
          )}
        </span>
      </div>
    </div>
  );
}

/** The one inset of the level, the menu rows' own (`menuRowClass`); under a title starts past inset, glyph and gap. */
const PAD = 'px-3';
const UNDER_TITLE = 'ml-9.5';

function Section({ section, tr, limit, onMore, renderRow }: {
  section: JobSection;
  tr: Tr;
  limit: number | null;
  onMore: () => void;
  renderRow: (row: JobRow) => ReactNode;
}) {
  const text = SECTION_TEXT[section.id];
  const rows = limit !== null ? section.rows.slice(0, limit) : section.rows;
  const hidden = section.rows.length - rows.length;
  const decide = section.id === 'decide';
  return (
    <div data-testid={`agents-jobs-section-${section.id}`} className="mt-1.5 first:mt-0.5">
      <div className={`flex items-center gap-1.5 ${PAD} pb-1 pt-1.5 text-mini font-semibold uppercase tracking-wide ${text.tone ?? 'text-app-text-secondary'}`}>
        {text.Icon && <text.Icon size={12} className="flex-none" aria-hidden="true" />}
        <span>{tr(text.label)}</span>
        <span className="tabular-nums font-normal">{section.rows.length}</span>
        {text.hint && <span className="ml-auto font-normal normal-case tracking-normal text-app-text-muted">{tr(text.hint)}</span>}
      </div>
      {decide
        ? rows.map((r) => (
          <div key={r.key} data-testid="agents-jobs-decide-card">{renderRow(r)}</div>
        ))
        : rows.map(renderRow)}
      {hidden > 0 && (
        <button type="button" data-testid="agents-jobs-more" onClick={onMore} className={`flex w-full items-center gap-1.5 ${PAD} py-1 text-mini text-app-text-secondary hover:text-app-text`}>
          <ChevronDown size={12} aria-hidden="true" />{tr('agentsJobs.more', { n: hidden })}
        </button>
      )}
    </div>
  );
}

function Row({ row, tr, isMobile, meta, right, failedWithdraw, onOpen, onWithdraw, onAutomation, timelineOpen = false, onTimeline }: {
  row: JobRow;
  tr: Tr;
  isMobile: boolean;
  meta: string;
  right: string;
  failedWithdraw: boolean;
  onOpen?: () => void;
  onWithdraw?: () => void;
  /** Opens the automation a gate waits in, in Topics' Automazioni. */
  onAutomation?: () => void;
  timelineOpen?: boolean;
  onTimeline?: () => void;
}) {
  const { Icon, tone } = leadOf(row);
  const title = jobRowTitle(tr, row);
  const live = row.tone === 'live' && !row.idleSince && !row.onCommand;
  const rowMenu = useJobRowMenu(row, { onOpen, onAutomation, onTimeline, onWithdraw });
  const body = (
    <>
      <span className="mt-0.5 flex h-4 w-4 flex-none items-center justify-center" title={tr(SOURCE_KIND[row.source])} data-kind-glyph={row.source}>
        {live
          ? row.pending ? <SparkLoader size={12} state="pending" /> : <SparkLoader size={12} activity="tool" />
          : <Icon size={14} className={tone} aria-hidden="true" />}
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={`min-w-0 truncate text-app-text ${isMobile ? 'text-body-lg' : 'text-compact'}`}>{title}</span>
          {row.fold && row.fold > 1 && (
            <span className="flex-none rounded-xs border border-app-border-light px-1 text-mini tabular-nums text-app-text-secondary">×{row.fold}</span>
          )}
          {row.pending && live && <PendingWords id={row.target?.kind === 'topic' ? row.target.id : undefined} />}
          {row.tone === 'quota' && <span className={`flex-none rounded-xs bg-amber-500/15 px-1 text-mini font-semibold ${WARNING_TEXT}`}>{tr('agentsJobs.chip.quota')}</span>}
          {row.tone === 'failed' && <span className={`flex-none rounded-xs px-1 text-mini font-semibold ${STATUS_CHIP.danger}`}>{tr('agentsJobs.chip.failed')}</span>}
        </span>
        {meta && (
          <span className="flex min-w-0 items-center gap-1 text-mini text-app-text-secondary">
            <JobProjectIcon iconPath={row.iconPath} hubIcon={row.hubIcon} />
            <span className="min-w-0 truncate">{meta}</span>
          </span>
        )}
        {row.target && live && <span className="mt-0.5 block"><AgentMeter id={row.target.id} /></span>}
        {timelineOpen && row.timeline && (
          <span data-testid="agents-jobs-timeline" className="mt-1 block border-l border-app-border-light pl-2">
            {row.timeline.map((line, i) => <span key={i} className="block text-mini text-app-text-secondary">{line}</span>)}
          </span>
        )}
        {row.steps && row.steps.length > 0 && (
          <span data-testid="agents-jobs-steps" className="mt-1.5 flex gap-0.75" aria-hidden="true">
            {row.steps.map((m, i) => <i key={i} data-step={m} className={`h-0.75 flex-1 rounded-full ${STEP_FILL[m]}`} />)}
          </span>
        )}
        {failedWithdraw && <span className={`block text-mini ${DANGER_TEXT}`}>{tr('agentsJobs.withdrawFailed')}</span>}
      </span>
      {right && <span className="mt-0.5 flex-none text-mini tabular-nums text-app-text-secondary">{right}</span>}
    </>
  );
  // `min-w-0`: a long second line is cut, it never pushes the row's own button off the level.
  const rowClass = (still: boolean) => `${menuRowClass(isMobile, { lines: true, still })} min-w-0`;
  if (row.tone === 'you') {
    // What it asks, in its words, and the one way to answer it from here.
    const touch = isMobile ? 'h-11' : 'coarse:h-11';
    return (
      <div {...rowMenu.target} data-testid={rowTestId(row)} data-kind={row.source} data-tone={row.tone} className="pb-1.5">
        {rowMenu.menu}
        <div className={rowClass(true)}>{body}</div>
        {row.question && (
          <div data-testid="agents-jobs-question" className={`${UNDER_TITLE} mr-3 text-app-text ${isMobile ? 'text-body-lg' : 'text-compact'}`}>“{row.question}”</div>
        )}
        {(onOpen || onAutomation) && (
          <div className={`${UNDER_TITLE} mt-1.5 flex flex-wrap gap-1.5`}>
            {onOpen && (
              <Button variant="primary" size="compact" testId="agents-jobs-open" onClick={onOpen} className={touch} trailing={<ChevronRight size={12} aria-hidden="true" />}>
                {tr(row.source === 'terminal' ? 'agentsJobs.openTerminal' : 'agentsJobs.openChat')}
              </Button>
            )}
            {!onOpen && onAutomation && (
              // Topics' own Automazioni, on this automation: on the phone too, and after the hub's pages are gone.
              <Button variant="primary" size="compact" testId="agents-jobs-open-hub" onClick={onAutomation} className={touch} trailing={<ChevronRight size={12} aria-hidden="true" />}>
                {tr('agentsJobs.openAutomations')}
              </Button>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <div {...rowMenu.target} data-testid={rowTestId(row)} data-kind={row.source} data-tone={row.tone} className="group flex items-start">
      {rowMenu.menu}
      {onOpen
        ? <button type="button" onClick={onOpen} className={rowClass(false)}>{body}</button>
        : <div className={rowClass(true)}>{body}</div>}
      {onTimeline && (
        <button
          type="button"
          data-testid="agents-jobs-timeline-toggle"
          aria-expanded={timelineOpen}
          aria-label={tr('agentsJobs.timeline')}
          title={tr('agentsJobs.timeline')}
          onClick={onTimeline}
          className={`mr-2 mt-1 flex flex-none items-center justify-center rounded-sm text-app-text-muted hover:bg-app-hover hover:text-app-text ${isMobile ? 'h-11 w-11' : 'h-6 w-6 coarse:h-11 coarse:w-11'}`}
        >
          <FoldArrow open={timelineOpen} />
        </button>
      )}
      {onWithdraw && (
        <button
          type="button"
          data-testid="agents-jobs-withdraw"
          aria-label={tr('agentsJobs.withdraw')}
          title={tr('agentsJobs.withdraw')}
          onClick={onWithdraw}
          className={`mr-2 mt-1 flex flex-none items-center justify-center rounded-sm text-app-text-muted hover:bg-app-hover hover:text-app-text ${isMobile ? 'h-11 w-11' : 'h-6 w-6 coarse:h-11 coarse:w-11'}`}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
