import { useState, type ReactNode } from 'react';
import { CONTEXT_CRITICAL_PERCENT } from '../../../../shared/context-thresholds';
import { foldChildren, sessionWeight } from '../../../../shared/task-countdown';
import { useSessionConsumption } from '../../hooks/useSessionConsumption';
import { useTaskContext } from '../../hooks/useTaskContext';
import { useLocale, useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { asksForAttention } from '../../lib/contextAttention';
import { contextLevelInk } from '../../lib/contextLevelInk';
import { treeMem } from '../../lib/consumptionTree';
import { formatMem } from '../../lib/machineProcesses';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { formatTps } from '../../lib/sessionConsumption';
import { useCardLiveWeight } from '../../state/cardLiveWeights';
import { useChildrenOf } from '../../state/childWork';
import { SubAgentRow } from '../Chat/SubAgentRow';
import { ConsumptionTree, type TreeFigures } from '../Processes/ConsumptionTree';
import { UsageAmount } from '../Shared/UsageAmount';
import { fmtTok } from './format';
import { fmtMem } from './liveWeight';
import '../../lib/i18n-card-words';

const HEAD = 'mb-1.5 text-compact font-semibold text-app-text-heading';

/**
 * From here the tree shows its memory column: the 28rem of `consumption-grid`, plus the
 * border of its frame. Under it the line is the only place that says the memory.
 */
const TREE_HAS_MEMORY = 'weight-memory-line';

/**
 * The usage of a card and, while it runs, the branch of the tree of the Processes view.
 * Processor and memory have one source, the branch: its rows bill a card its slice of the server
 * alone, the per-session reading its slice of everything the server runs, and the two differ by
 * hundreds of MB. That reading answers only when there is no branch, under a name that says so.
 */
export function TaskWeight({ task }: { task: BoardTask }) {
  const [tree, setTree] = useState<TreeFigures>();
  const running = task.status === 'in_progress';
  return (
    <TaskUsage task={task} tree={tree}>
      {running && <div className="pt-3 empty:hidden"><ConsumptionTree session={`card:${task.id}`} onFigures={setTree} /></div>}
    </TaskUsage>
  );
}

/**
 * What a card's session costs, one figure per line: nothing here changes what
 * anybody does next, so it waits in the panel. The detail of a figure (what is
 * cache, what the sub-agents spent, which processes) is in its hover. A figure
 * nobody measured has no line: no dash and no zero stands for it.
 */
function TaskUsage({ task, tree, children }: { task: BoardTask; tree: TreeFigures; children: ReactNode }) {
  const tr = useT();
  const locale = useLocale();
  const running = task.status === 'in_progress';
  const { answer } = useSessionConsumption('/api/usage/consumption', 5_000, running);
  const session = running ? answer?.sessions.find((s) => s.cardId === task.id) ?? null : null;
  // The checks before review run beside the session, under the card: their memory is not the session's.
  const live = useCardLiveWeight(task.id);
  const context = useTaskContext(task.assignedTopicId);
  const kids = foldChildren(useChildrenOf(task.assignedTopicId).map((c) => ({ billableTokens: c.weight?.billableTokens ?? 0, costCents: c.weight?.costCents ?? 0 })));
  const w = sessionWeight({
    usedTokens: context?.usedTokens ?? null, windowTokens: context?.windowTokens ?? null, estimated: context?.estimated,
    billableTokens: task.agentTokens, cacheReadTokens: task.agentCacheReadTokens, costCents: task.agentCostCents,
  });
  // The card's counter grows when a turn closes, the session's as it goes: in a first turn only the second is above zero.
  const tokens = Math.max(w.billableTokens, session?.tokens?.total ?? 0);
  // Only with no branch: until the tree answers there is no figure, and never this one in its place.
  const apart = running && tree === null;
  const apartMB = live?.memMB ?? session?.memMB ?? null;
  const cpu = live?.cpuPct ?? session?.cpuPct;
  const memory = tree ? treeMem(tree.memMB) : apart && apartMB !== null ? formatMem(apartMB) : '';
  const spoken = (parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' · ') || undefined;
  const memoryLine = tree && memory ? TREE_HAS_MEMORY : '';
  const rows = [
    w.costCents > 0 && <Row key="quota" testId="session-weight-quota" label={tr('task.usage.quota')}><UsageAmount testId="session-weight-cost" listCents={w.costCents} /></Row>,
    w.percent != null && w.usedTokens != null && (
      <Row key="context" testId="session-weight-context" label={tr('task.usage.context')}
        title={spoken([tr('board.weight.contextTitle', { used: fmtTok(w.usedTokens), pct: w.percent }), w.untilCompactionTokens != null && tr('board.weight.compaction', { n: fmtTok(w.untilCompactionTokens) })])}>
        <ContextBar percent={w.percent} ink={asksForAttention(context) ? contextLevelInk(w.level) : ''} />
        {w.estimated ? '≈ ' : ''}{w.percent}%
      </Row>
    ),
    session?.model && <Row key="model" testId="session-weight-model" label={tr('task.usage.model')}>{friendlyModelLabel(session.model)}</Row>,
    tokens > 0 && (
      <Row key="tokens" testId="session-weight-tokens" label={tr('task.usage.tokens')} title={spoken([
        tr('board.weight.tokens', { n: tokens.toLocaleString(locale) }),
        w.cacheReadTokens > 0 && tr('board.weight.cache', { n: fmtTok(w.cacheReadTokens) }),
        kids.billableTokens > 0 && tr('task.usage.ofAgents', { n: fmtTok(kids.billableTokens) }),
        session?.tps != null && tr('task.usage.speed', { n: formatTps(session.tps) }),
      ])}>{fmtTok(tokens)}</Row>
    ),
    running && (memory || session?.machine) && (
      <Row key="memory" testId="session-weight-memory" className={memoryLine} label={tr(apart && memory ? 'task.usage.memoryShared' : 'task.usage.memory')} title={spoken([
        ...(apart ? session?.procs ?? [] : []).slice(0, 4).map((p) => `${p.count > 1 ? `${p.count} ` : ''}${p.name} ${formatMem(p.memMB)}`),
        !!live?.checkMB && tr('board.liveWeight.checks', { mem: fmtMem(live.checkMB), peak: fmtMem(live.checkPeakMB ?? live.checkMB) }),
      ])}>
        {memory || tr('task.usage.elsewhere', { name: session!.machine! })}
      </Row>
    ),
    apart && cpu != null && <Row key="cpu" testId="session-weight-cpu" label={tr('task.usage.cpuShared')}>{`${cpu.toLocaleString(locale, { maximumFractionDigits: 1 })}%`}</Row>,
    session && session.startedAt !== null && <Row key="started" testId="session-weight-started" label={tr('task.usage.started')}>{startedText(session.startedAt, locale)}</Row>,
  ].filter(Boolean);
  // No figure and no branch: no empty box above the bar of the card.
  if (rows.length === 0 && !children) return null;
  return (
    <div className="@container/weight mx-3">
      {rows.length > 0 && (
        <section data-testid="session-weight" className={`pt-3 ${rows.length === 1 && rows[0] && rows[0].key === 'memory' ? memoryLine : ''}`}>
          <h4 className={HEAD}>{tr('task.usage.title')}</h4>
          <ul className="m-0 list-none space-y-1 p-0 text-compact tabular-nums text-app-text-secondary">{rows}</ul>
        </section>
      )}
      {children}
    </div>
  );
}

function Row({ label, title, testId, className = '', children }: { label: string; title?: string; testId: string; className?: string; children: ReactNode }) {
  return (
    <li className={`flex items-center justify-between gap-3 ${className}`} title={title}>
      <span>{label}</span>
      <span data-testid={testId} className="inline-flex min-w-0 items-center gap-2 text-app-text">{children}</span>
    </li>
  );
}

/** Here a bar does fill up: a window has an end, and the mark is where the session is compacted. */
function ContextBar({ percent, ink }: { percent: number; ink: string }) {
  return (
    <span aria-hidden="true" className={`relative inline-block h-1.5 w-20 rounded-full ${ink || 'text-app-text-secondary'}`}>
      <span className="absolute inset-0 rounded-full bg-current opacity-20" />
      <span className="absolute inset-y-0 left-0 rounded-full bg-current" style={{ width: `${percent}%` }} />
      <span className="absolute -inset-y-0.5 w-0.5 bg-app-text" style={{ left: `${CONTEXT_CRITICAL_PERCENT}%` }} />
    </span>
  );
}

function startedText(at: number, locale: string): string {
  const day = new Date(at);
  const today = day.toDateString() === new Date().toDateString();
  return day.toLocaleString(locale, { hour: '2-digit', minute: '2-digit', ...(today ? {} : { day: 'numeric', month: 'short' }) });
}

/** The sub-agents at work for this card, each with its own line: the rows its chat shows. */
export function TaskAgents({ task }: { task: BoardTask }) {
  const tr = useT();
  const agents = useChildrenOf(task.status === 'in_progress' ? task.assignedTopicId : null);
  if (agents.length === 0) return null;
  return (
    <section data-testid="task-agents" className="px-3 pt-3">
      <h4 className={HEAD}>{tr('task.agents.title')} <span className="font-normal tabular-nums text-app-text-secondary">{agents.length}</span></h4>
      <div className="-mx-2.5">{agents.map((a) => <SubAgentRow key={a.id} row={a} />)}</div>
    </section>
  );
}
