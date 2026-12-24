/**
 * A session on the monitor of the PC (`/schermo/<id>`): title, project, model, a
 * clock that runs, then the four numbers that matter there (tokens, tokens per
 * second, CPU, memory). The work it shows runs on another machine, which has no
 * tree to read: everywhere else a session is a row of `ConsumptionTree`.
 *
 * A process several sessions use is split between them and the memory cell says
 * how (`1/2 server`); the rule is printed once under the list.
 */
import type { ReactNode } from 'react';
import { Server, Zap } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import CONSUMPTION_IT from '../../lib/i18n-consumption-it';
import CONSUMPTION_EN from '../../lib/i18n-consumption-en';
import { STATUS_CHIP, STATUS_ICON } from '../../lib/statusVisual';
import { formatMem } from '../../lib/machineProcesses';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { clockOf, formatTps } from '../../lib/sessionConsumption';
import type { ConsumptionAnswer, ConsumptionShare, SessionConsumption } from '../../../../shared/session-consumption';
import { fmtTok } from '../Board/format';
import { StatusIcon } from '../Board/atoms';
import { FAINT } from '../Processes/processesStyles';

addCatalogue('it', CONSUMPTION_IT);
addCatalogue('en', CONSUMPTION_EN);

type Tr = ReturnType<typeof useT>;

const pct1 = (v: number): string => `${(Math.round(v * 10) / 10).toString().replace('.', ',')}%`;

function shareText(s: ConsumptionShare, tr: Tr): string {
  return tr('consumption.shareLine', { what: tr(`consumption.root.${s.id}`), of: s.of, total: formatMem(s.totalMB) });
}

/** One of the four numbers: the label in capitals, the value, one line of note. */
function Metric({ label, value, note, title, testId, tone = '' }: { label: string; value: string; note?: ReactNode; title?: string; testId: string; tone?: string }) {
  return (
    <div className="min-w-0 px-2.5 pb-2 pt-1.5" title={title} data-testid={testId}>
      <div className={`text-mini uppercase tracking-[0.04em] ${FAINT}`}>{label}</div>
      <div className={`mt-0.5 whitespace-nowrap text-body-lg tabular-nums text-app-text ${tone}`} data-testid={`${testId}-value`}>{value}</div>
      <div className={`h-4 truncate text-mini tabular-nums ${FAINT}`}>{note}</div>
    </div>
  );
}

export function ScreenSession({ session: s, now, windowS, machineLabel }: {
  session: SessionConsumption; now: number; windowS: number; machineLabel?: string | null;
}) {
  const tr = useT();
  const sharedMB = s.memMB !== null && s.ownMB !== null ? s.memMB - s.ownMB : 0;
  const t = s.tokens;
  const tokensTitle = t
    ? (t.input === null ? tr('consumption.tokensTotalOnly') : tr('consumption.tokensTitle', { input: fmtTok(t.input), output: fmtTok(t.output ?? 0), cacheRead: fmtTok(t.cacheRead ?? 0), cacheWrite: fmtTok(t.cacheWrite ?? 0) }))
    : tr('consumption.tokensNone');
  const memNote = s.machine !== null
    ? tr('consumption.on', { name: s.machine })
    : sharedMB > 0
      ? [tr('consumption.memoryShared', { mb: formatMem(sharedMB) }), ...s.shares.map((x) => `1/${x.of} ${tr(`consumption.root.${x.id}`)}`)].join(' · ')
      : null;
  const memTitle = s.machine !== null ? tr('consumption.memoryRemote', { name: s.machine }) : s.shares.map((x) => shareText(x, tr)).join('\n') || undefined;
  const detail = [s.project, s.model ? friendlyModelLabel(s.model) : null, machineLabel ?? null].filter(Boolean);
  const procsLine = s.procs.slice(0, 3).map((p) => `${p.count > 1 ? tr('consumption.procsCount', { name: p.name, n: p.count }) : p.name} ${formatMem(p.memMB)}`).join(' · ');
  const elapsed = s.startedAt === null ? null : clockOf(now - s.startedAt);
  return (
    <div className="flex-none border-b border-app-border-subtle last:border-b-0" data-testid="session-row" data-kind={s.kind} data-state={s.state} data-session={s.key}>
      <div className="flex min-w-0 items-center gap-2 px-2.5 pt-2">
          {s.kind === 'card' ? <StatusIcon status="in_progress" /> : <Zap size={14} className="flex-none text-app-text-secondary" aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate text-body-lg font-semibold text-app-text" data-testid="session-title">{s.title}</span>
          {s.awaiting && <span className={`flex flex-none items-center gap-1 rounded px-1.5 py-0.5 text-mini font-medium ${STATUS_CHIP.wait}`} data-testid="session-awaiting"><STATUS_ICON.wait size={11} aria-hidden="true" />{tr('board.card.awaitingYou')}</span>}
          {elapsed !== null && <span className="flex-none text-title font-semibold tabular-nums text-app-text-heading" data-testid="session-clock" title={tr('consumption.time')}>{elapsed}</span>}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 pb-0.5 pl-8 pr-2.5 text-compact text-app-text-secondary">
          <span className="min-w-0 truncate" data-testid="session-detail">{detail.join(' · ')}</span>
          <span className="flex-1" />
          {s.from && <span className="flex flex-none items-center gap-1 whitespace-nowrap"><Server className="h-3 w-3 text-app-text-muted" aria-hidden="true" />{tr('consumption.from', { who: s.from })}</span>}
      </div>
      <div className="grid grid-cols-4">
        <Metric label={tr('consumption.tokens')} value={t ? fmtTok(t.total) : '-'} testId="session-tokens" title={tokensTitle}
          note={t && t.input !== null ? `↓${fmtTok(t.input)} ↑${fmtTok(t.output ?? 0)}` : t ? tr('consumption.tokensTotalOnly') : undefined} />
        <Metric label={tr('consumption.tps')} value={s.tps === null ? '-' : formatTps(s.tps)} testId="session-tps"
          title={s.tps === null ? tr('consumption.tpsNone') : tr('consumption.tpsTitle', { s: windowS })} note={s.tps === null ? undefined : `${windowS} s`} />
        <Metric label={tr('consumption.cpu')} value={s.cpuPct === null ? '-' : pct1(s.cpuPct)} testId="session-cpu" title={tr('consumption.cpuTitle')} note={s.cpuPct === null ? undefined : machineLabel ? tr('consumption.cpuNoteOf', { name: machineLabel }) : tr('consumption.cpuNote')} />
        <Metric label={tr('consumption.memory')} value={s.memMB === null ? '-' : formatMem(s.memMB)} testId="session-memory" title={memTitle} note={memNote} />
      </div>
      {s.remote.map((r, i) => (
        <div key={i} className={`flex min-w-0 items-center gap-2 px-2.5 pb-1.5 text-compact text-app-text-secondary`} data-testid="session-remote">
          <Server size={13} className={`flex-none ${FAINT}`} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{r.where ? tr('consumption.remoteOn', { name: r.where, what: r.what }) : tr('consumption.remote', { what: r.what })}{r.of > 1 ? ` · ${tr('consumption.remoteShare', { of: r.of })}` : ''}{r.since !== null ? ` · ${tr('consumption.remoteSince', { time: clockOf(now - r.since) })}` : ''}</span>
          {r.memMB !== null && <span className="flex-none tabular-nums">{formatMem(r.memMB)}</span>}
          {r.cpuPct !== null && <span className="flex-none tabular-nums" title={tr('consumption.cpuTitle')}>{pct1(r.cpuPct)}</span>}
        </div>
      ))}
      {procsLine && (
        <div className={`truncate px-2.5 pb-1.5 text-compact tabular-nums ${FAINT}`} data-testid="session-procs">{procsLine}</div>
      )}
    </div>
  );
}

/** Under the list: what is not a session's, and the split rule in words. */
export function ConsumptionNotes({ answer, compact = false }: { answer: ConsumptionAnswer; compact?: boolean }) {
  const tr = useT();
  const lines = [
    answer.idle.sessions > 0 ? tr('consumption.idle', { n: answer.idle.sessions, mem: formatMem(answer.idle.memMB) }) : null,
    answer.unattributed.processes > 0 ? tr('consumption.unattributed', { mem: formatMem(answer.unattributed.memMB) }) : null,
    answer.sessions.some((s) => s.shares.length > 0) ? tr('consumption.rule') : null,
  ].filter((l): l is string => l !== null);
  if (lines.length === 0) return null;
  return (
    <div className={`border-t border-app-border-subtle px-2.5 py-1.5 ${compact ? 'text-mini' : 'text-compact'} ${FAINT}`} data-testid="consumption-notes">
      {lines.map((l) => <div key={l} className="truncate">{l}</div>)}
    </div>
  );
}
