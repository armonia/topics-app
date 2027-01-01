/**
 * The sessions of one agent, each with its state and its last activity;
 * sub-agents sit under the session that spawned them. A session opens as from
 * the sidebar. The grouping is `lib/agentSessions`.
 */
import { useState } from 'react';
import { ChevronRight, SquareTerminal, TriangleAlert } from 'lucide-react';
import { ClaudeIcon } from '../Shared/ClaudeIcon';
import { useT } from '../../hooks/useT';
import { useAgo } from './useAgo';
import { useChannelTitles } from '../../state/agentGroups';
import { agentSessionName } from '../../lib/agentSessions';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import type { AgentGroup, AgentSession, AgentSessionState, AgentTerminal } from '../../lib/agentSessions';
import { STATUS_INK } from '../../lib/statusVisual';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { loaderActivityForAction } from '../Layout/loaderState';
import { openChatWithQuestions } from '../../state/chatQuestions';
import { QuestionsChip } from '../Sidebar/QuestionsChip';
import { usePendingReasonKey, useTerminalAction, useTopicAction } from '../../state/agentActionHooks';
import type { AgentAction } from '../../../../shared/agent-action';
import { Button, RowButton } from '../../ui/primitives/Button';
import { FACT_SIGNALS } from '../../lib/rowState';

const Waits = FACT_SIGNALS.waiting.sign!;
const ASKS = { ...FACT_SIGNALS['needs-you'], sign: FACT_SIGNALS['needs-you'].sign! };

type Tr = ReturnType<typeof useT>;

// Working is the sky of in_progress, not green: green is "done", and an agent
// at work is not done (`lib/statusVisual.ts`).
/** The state glyph of an agent: the same family as the cards (spinning half pie at work, amber alert when it waits on you). */
export function AgentStateGlyph({ state, action }: { state: AgentSessionState; action?: AgentAction }) {
  // The wrapper names the state, as every other loader slot does (`data-loader-state`): the canvas cannot say it.
  // `pending`: its turn is closed or sits on a wait tool, it waits on work that is not you (`agentGroups`).
  if (state === 'pending') return <span data-loader-state="pending" className={`inline-flex flex-shrink-0 ${FACT_SIGNALS.waiting.ink}`}><Waits size={10} aria-hidden="true" /></span>;
  if (state === 'working') return <span data-loader-state="working" className="inline-flex flex-shrink-0"><SparkLoader size={10} activity={loaderActivityForAction(action) ?? 'think'} /></span>;
  if (state === 'waiting') return <ASKS.sign size={10} aria-hidden="true" className={`flex-shrink-0 ${ASKS.ink}`} />;
  return <span className="h-2 w-2 flex-shrink-0 rounded-full bg-app-border-light" aria-hidden="true" />;
}
const TEXT: Record<AgentSessionState, string> = { working: STATUS_INK.working, pending: FACT_SIGNALS.waiting.ink, waiting: ASKS.ink, idle: 'text-app-text-muted' };

function openTerminal(id: string, name: string) {
  window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: id, name } }));
}

function PendingReason({ topicId }: { topicId: string }) {
  const tr = useT();
  return <>{tr(usePendingReasonKey(topicId))}</>;
}

function SessionRow({ s, depth, tr, ago, name }: { s: AgentSession; depth: number; tr: Tr; ago: (at: number) => string; name: (raw: string, key?: string | null) => string }) {
  const action = useTopicAction(s.topic.id);
  return (
    <>
      <li>
        <RowButton
          data-testid="agents-session"
          onClick={() => openChatWithQuestions(s.topic.id)}
          className="flex items-center gap-2 rounded px-2 py-1.5"
          style={{ paddingLeft: 8 + depth * 18 }}
        >
          {s.error
            ? <TriangleAlert size={12} className={`flex-shrink-0 ${DANGER_TEXT}`} aria-hidden="true" />
            : <AgentStateGlyph state={s.state} action={action} />}
          <span className="min-w-0 flex-1 truncate text-prose text-app-text">{name(s.topic.name, s.topic.sessionKey)}</span>
          <QuestionsChip topicIds={[s.topic.id]} ownId={s.topic.id} />
          {s.error && <span data-testid="agents-session-error" className={`flex-shrink-0 text-mini ${DANGER_TEXT}`}>{tr('agents.error')}</span>}
          {s.state !== 'idle' && <span data-testid="agents-session-state" className={`flex-shrink-0 text-mini ${TEXT[s.state]}`}>{s.state === 'pending' ? <PendingReason topicId={s.topic.id} /> : tr(`agents.state.${s.state}`)}</span>}
          <span className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">{ago(s.lastActivity)}</span>
          <ChevronRight size={12} className="flex-shrink-0 text-app-text-muted" aria-hidden="true" />
        </RowButton>
      </li>
      {s.children.map((c) => <SessionRow key={c.topic.id} s={c} depth={depth + 1} tr={tr} ago={ago} name={name} />)}
      {s.terminals.map((t) => <TerminalRow key={t.terminal.id} t={t} depth={depth + 1} tr={tr} ago={ago} />)}
    </>
  );
}

/** A sub-agent running in a terminal (the CLI): it opens as a terminal pane. */
function TerminalRow({ t, depth, tr, ago }: { t: AgentTerminal; depth: number; tr: Tr; ago: (at: number) => string }) {
  const { id, name, type } = t.terminal;
  const action = useTerminalAction(id);
  return (
    <>
      <li>
        <RowButton
          data-testid="agents-terminal"
          onClick={() => openTerminal(id, name)}
          className="flex items-center gap-2 rounded px-2 py-1.5"
          style={{ paddingLeft: 8 + depth * 18 }}
        >
          <AgentStateGlyph state={t.state} action={action} />
          {type === 'claude-code'
            ? <ClaudeIcon size={12} className="flex-shrink-0 text-app-text-secondary" />
            : <SquareTerminal size={12} className="flex-shrink-0 text-app-text-secondary" aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate text-prose text-app-text">{name}</span>
          {t.state !== 'idle' && <span className={`flex-shrink-0 text-mini ${TEXT[t.state]}`}>{tr(`agents.state.${t.state}`)}</span>}
          <span className="flex-shrink-0 text-mini tabular-nums text-app-text-muted">{ago(t.lastActivity)}</span>
          <ChevronRight size={12} className="flex-shrink-0 text-app-text-muted" aria-hidden="true" />
        </RowButton>
      </li>
      {t.children.map((c) => <TerminalRow key={c.terminal.id} t={c} depth={depth + 1} tr={tr} ago={ago} />)}
    </>
  );
}

/** Sessions shown before «show more». */
const VISIBLE = 6;

export function AgentSessions({ group }: { group: AgentGroup }) {
  const tr = useT();
  const ago = useAgo();
  const titles = useChannelTitles();
  const cli = tr('agents.cli');
  const name = (raw: string, key?: string | null) => agentSessionName(raw, titles, cli, key);
  const [all, setAll] = useState(false);
  return (
    <div data-testid="agents-group">
      <p data-testid="agents-group-counts" className="m-0 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-mini text-app-text-secondary">
        {group.waiting > 0 && <span className={`flex items-center gap-1 ${ASKS.ink}`}><AgentStateGlyph state="waiting" />{tr('agents.waitingYou', { n: group.waiting })}</span>}
        {group.working > 0 && <span className={`flex items-center gap-1 ${STATUS_INK.working}`}><AgentStateGlyph state="working" />{tr('agents.working', { n: group.working })}</span>}
        {group.pending > 0 && <span data-testid="agents-group-pending" className={`flex items-center gap-1 ${FACT_SIGNALS.waiting.ink}`}><AgentStateGlyph state="pending" />{tr('agents.pending', { n: group.pending })}</span>}
        {group.errors > 0 && <span className={`flex items-center gap-1 ${DANGER_TEXT}`}><TriangleAlert size={11} aria-hidden="true" />{tr('agents.errors', { n: group.errors })}</span>}
        <span className="tabular-nums">{group.total === 1 ? tr('agents.sessionsOne') : tr('agents.sessions', { n: group.total })} · {tr('agents.last', { when: ago(group.lastActivity) })}</span>
      </p>
      <ul className="m-0 list-none rounded border border-app-border bg-surface p-1">
        {(all ? group.sessions : group.sessions.slice(0, VISIBLE)).map((s) => <SessionRow key={s.topic.id} s={s} depth={0} tr={tr} ago={ago} name={name} />)}
        {group.terminals.map((t) => <TerminalRow key={t.terminal.id} t={t} depth={0} tr={tr} ago={ago} />)}
      </ul>
      {!all && group.sessions.length > VISIBLE && (
        <Button variant="ghost" size="compact" testId="agents-more" className="mt-1 coarse:min-h-11" onClick={() => setAll(true)}>{tr('agents.more', { n: group.sessions.length - VISIBLE })}</Button>
      )}
    </div>
  );
}
