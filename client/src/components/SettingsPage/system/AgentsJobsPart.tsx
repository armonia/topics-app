/**
 * WHO IS WORKING, WHO WAITS, WHO HAS FINISHED (HUBBR-13), with the rows of the
 * page. The list, its words and the one command on a queued job are those of
 * the menu's level (`useAgentsJobsList`, `agentsJobsWords`).
 */
import { CloudOff, X } from 'lucide-react';
import { useLocale, useT } from '../../../hooks/useT';
import { DANGER_TEXT, WARNING_TEXT } from '../../../lib/popoverStyles';
import { STATUS_CHIP, STATUS_DOT, STATUS_INK } from '../../../lib/statusVisual';
import type { JobRow } from '../../../lib/agentsJobs';
import { openAutomation, openAutomationsCalendar } from '../../../state/automationTarget';
import { Button, TextButton } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { AgentMeter } from '../../Board/WorkMeter';
import { SparkLoader } from '../../Layout/StreamingIndicator';
import { Segmented } from '../../Shared/Segmented';
import { JobProjectIcon } from '../../Sidebar/JobProjectIcon';
import { jobRowTitle, openJobRow } from '../../Sidebar/jobRowWords';
import {
  FILTERS, SECTION_TEXT, SOURCE_KIND, STEP_FILL, TODAY_VISIBLE,
  leadOf, metaOf, rightOf, rowTestId, useJobRowMenu,
} from '../../Sidebar/agentsJobsWords';
import { PendingWords } from '../../Sidebar/PendingWords';
import { useAgentsJobsList } from '../../Sidebar/useAgentsJobsList';
import { Said, SubHead } from './rows';

export function AgentsJobsPart() {
  const tr = useT();
  const locale = useLocale();
  const {
    view, hub, hubPresent, now, clock, quotaOf, filter, setChosen, sections, hubDown, downFor,
    withdraw, failedWithdraw, showAllToday, setShowAllToday, timelineOpen, setTimelineOpen,
  } = useAgentsJobsList();
  const reading = hubPresent && hub.state === 'reading';

  return (
    <SettingGroup
      title={tr('settingsPage.item.agentsJobs')}
      description={hubPresent && (
        <span data-testid="agents-jobs-freshness" className="flex items-center gap-1.5">
          <span className={`h-1.5 w-1.5 rounded-full ${hubDown ? STATUS_DOT.wait : STATUS_DOT.ok}`} aria-hidden="true" />
          {reading ? tr('agentsJobs.reading') : hubDown ? tr('agentsJobs.hubDownFor', { t: downFor }) : tr('agentsJobs.updated')}
        </span>
      )}
      actions={(
        <Segmented
          value={filter}
          options={FILTERS.map((f) => ({
            value: f, label: tr(`agentsJobs.filter.${f}`), count: view.counts[f],
            countClassName: f === 'waiting' && view.decide > 0 ? STATUS_INK.wait : undefined,
          }))}
          onChange={(f) => { setChosen(f); setShowAllToday(false); }}
          ariaLabel={tr('agentsJobs.open')}
          testId="agents-jobs-filter"
          className="coarse:min-h-11"
        />
      )}
    >
      {filter === 'running' && view.decide > 0 && (
        <div data-testid="agents-jobs-band" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 bg-amber-500/10 px-3.5 py-2.5">
          <span className={`h-2 w-2 flex-none rounded-full ${STATUS_DOT.wait}`} aria-hidden="true" />
          <span className="min-w-0 flex-1 text-prose text-app-text">{view.decide === 1 ? tr('agentsJobs.bandOne') : tr('agentsJobs.band', { n: view.decide })}</span>
          <Button variant="outline" size="compact" className="coarse:h-11" testId="agents-jobs-to-waiting" onClick={() => setChosen('waiting')}>{tr('agentsJobs.filter.waiting')}</Button>
        </div>
      )}
      {filter === 'running' && view.conflicts.map((c) => (
        // Two sessions editing one file: the proxy's warning.
        <div key={c.path} data-testid="agents-jobs-conflict" title={c.path} className={`break-words bg-amber-500/10 px-3.5 py-2.5 text-prose ${WARNING_TEXT}`}>
          {tr('agentsJobs.conflict', { n: c.count, file: c.file })}
        </div>
      ))}
      {hubPresent && hub.state === 'ok' && filter !== 'waiting' && view.proxyState !== 'ok' && (
        <div data-testid="agents-jobs-proxy-state"><Said>{tr(view.proxyState === 'monitorOff' ? 'agentsJobs.proxyMonitorOff' : 'agentsJobs.proxySilent')}</Said></div>
      )}
      {hubDown && (
        <div data-testid="agents-jobs-hub-down" className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3.5 py-2.5 text-prose ${WARNING_TEXT}`}>
          <CloudOff size={14} className="flex-none" aria-hidden="true" />
          <span className="min-w-0 flex-1 basis-48">{hub.okAt !== null ? tr('agentsJobs.hubDownSince', { t: downFor, time: clock(hub.okAt) }) : tr('agentsJobs.hubDown')}</span>
          <Button variant="outline" size="compact" className="coarse:h-11" testId="agents-jobs-retry" onClick={() => { hub.reread(); }}>{tr('agentsJobs.retry')}</Button>
        </div>
      )}
      {sections.length === 0 && (
        <div data-testid="agents-jobs-empty"><Said>{reading ? tr('agentsJobs.reading') : tr(`agentsJobs.empty.${filter}`)}</Said></div>
      )}
      {sections.map((s) => {
        const limit = s.id === 'today' && !showAllToday ? TODAY_VISIBLE : null;
        const rows = limit !== null ? s.rows.slice(0, limit) : s.rows;
        const hidden = s.rows.length - rows.length;
        const text = SECTION_TEXT[s.id];
        return (
          <div key={s.id} data-testid={`agents-jobs-section-${s.id}`} className="divide-y divide-app-border">
            <SubHead>
              <span className={text.tone}>{tr(text.label)}</span> <span className="font-normal tabular-nums">{s.rows.length}{text.hint && ` · ${tr(text.hint)}`}</span>
            </SubHead>
            {rows.map((row) => (
              <Row
                key={row.key}
                row={row}
                meta={metaOf(tr, row, locale, now, quotaOf)}
                right={rightOf(tr, row, clock, now)}
                failedWithdraw={row.cancelId !== undefined && failedWithdraw === row.cancelId}
                timelineOpen={timelineOpen === row.key}
                onTimeline={row.timeline?.length ? () => setTimelineOpen(timelineOpen === row.key ? null : row.key) : undefined}
                onOpen={row.target ? () => openJobRow(row) : undefined}
                onAutomation={row.automationKey ? () => openAutomation(row.automationKey!) : undefined}
                onWithdraw={row.cancelId ? () => { void withdraw(row.cancelId!); } : undefined}
              />
            ))}
            {hidden > 0 && (
              <div className="px-3.5 py-2">
                <Button variant="ghost" size="compact" className="coarse:h-11" testId="agents-jobs-more" onClick={() => setShowAllToday(true)}>{tr('agentsJobs.more', { n: hidden })}</Button>
              </div>
            )}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3.5 py-2.5 text-compact text-app-text-secondary">
        <span>{tr('agentsJobs.footer')}</span>
        <TextButton tone="link" className="min-h-6 coarse:min-h-11" data-testid="agents-jobs-board" onClick={() => { window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'board' } })); }}>
          {tr('agentsJobs.footer.board')}
        </TextButton>
        {hubPresent && (
          <>
            <span aria-hidden="true">·</span><span>{tr('agentsJobs.footer.calendar')}</span>
            <TextButton tone="link" className="min-h-6 coarse:min-h-11" data-testid="agents-jobs-automations" onClick={() => { openAutomationsCalendar(); }}>
              {tr('agentsJobs.footer.automations')}
            </TextButton>
          </>
        )}
      </div>
    </SettingGroup>
  );
}

function Row({ row, meta, right, failedWithdraw, timelineOpen, onTimeline, onOpen, onAutomation, onWithdraw }: {
  row: JobRow;
  meta: string;
  right: string;
  failedWithdraw: boolean;
  timelineOpen: boolean;
  onTimeline?: () => void;
  onOpen?: () => void;
  onAutomation?: () => void;
  onWithdraw?: () => void;
}) {
  const tr = useT();
  const { Icon, tone } = leadOf(row);
  const title = jobRowTitle(tr, row);
  const live = row.tone === 'live' && !row.idleSince && !row.onCommand;
  const rowMenu = useJobRowMenu(row, { onOpen, onAutomation, onTimeline, onWithdraw });
  return (
    <div {...rowMenu.target} data-testid={rowTestId(row)} data-kind={row.source} data-tone={row.tone} className="flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2">
      {rowMenu.menu}
      <span className="flex h-4 w-4 flex-none items-center justify-center self-start pt-1" title={tr(SOURCE_KIND[row.source])} data-kind-glyph={row.source}>
        {live
          ? row.pending ? <SparkLoader size={12} state="pending" /> : <SparkLoader size={12} activity="tool" />
          : <Icon size={14} className={tone} aria-hidden="true" />}
      </span>
      <div className="min-w-0 flex-1 basis-56">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-prose text-app-text" title={title}>{title}</span>
          {row.fold && row.fold > 1 && <span className="flex-none rounded-xs border border-app-border-light px-1 text-mini tabular-nums text-app-text-secondary">×{row.fold}</span>}
          {row.pending && live && <PendingWords id={row.target?.kind === 'topic' ? row.target.id : undefined} />}
          {row.tone === 'quota' && <span className={`flex-none rounded-xs bg-amber-500/15 px-1 text-mini font-semibold ${WARNING_TEXT}`}>{tr('agentsJobs.chip.quota')}</span>}
          {row.tone === 'failed' && <span className={`flex-none rounded-xs px-1 text-mini font-semibold ${STATUS_CHIP.danger}`}>{tr('agentsJobs.chip.failed')}</span>}
        </div>
        <div className="flex min-w-0 items-center gap-1 text-compact text-app-text-secondary">
          <JobProjectIcon iconPath={row.iconPath} hubIcon={row.hubIcon} />
          <span className="min-w-0 break-words">{[meta, right].filter(Boolean).join(' · ')}</span>
        </div>
        {row.question && <p data-testid="agents-jobs-question" className="mt-0.5 break-words text-prose text-app-text">“{row.question}”</p>}
        {row.target && live && <span className="mt-0.5 block"><AgentMeter id={row.target.id} /></span>}
        {timelineOpen && row.timeline && (
          <span data-testid="agents-jobs-timeline" className="mt-1 block border-l border-app-border-light pl-2">
            {row.timeline.map((line, i) => <span key={i} className="block break-words text-compact text-app-text-secondary">{line}</span>)}
          </span>
        )}
        {row.steps && row.steps.length > 0 && (
          <span data-testid="agents-jobs-steps" className="mt-1.5 flex gap-0.75" aria-hidden="true">
            {row.steps.map((m, i) => <i key={i} data-step={m} className={`h-0.75 flex-1 rounded-full ${STEP_FILL[m]}`} />)}
          </span>
        )}
        {failedWithdraw && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('agentsJobs.withdrawFailed')}</p>}
      </div>
      {(onTimeline || onWithdraw || onOpen || onAutomation) && (
        <div className="ml-auto flex flex-none flex-wrap items-center justify-end gap-1.5">
          {onTimeline && (
            <Button variant="ghost" size="compact" className="coarse:h-11" testId="agents-jobs-timeline-toggle" expanded={timelineOpen} onClick={onTimeline}>{tr('settingsSystem.jobs.timeline')}</Button>
          )}
          {onWithdraw && (
            <Button variant="outline" size="compact" icon={X} className="coarse:h-11" testId="agents-jobs-withdraw" onClick={onWithdraw}>{tr('agentsJobs.withdraw')}</Button>
          )}
          {onOpen ? (
            <Button variant={row.tone === 'you' ? 'primary' : 'outline'} size="compact" className="coarse:h-11" testId="agents-jobs-open" onClick={onOpen}>
              {tr(row.source === 'terminal' ? 'agentsJobs.openTerminal' : 'agentsJobs.openChat')}
            </Button>
          ) : onAutomation && (
            <Button variant={row.tone === 'you' ? 'primary' : 'outline'} size="compact" className="coarse:h-11" testId="agents-jobs-open-hub" onClick={onAutomation}>
              {tr('agentsJobs.openAutomations')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
