/**
 * THE SUB-AGENT CARD (SUBAGENT-16): the card of a `spawn_agent` call and of
 * each result a child reports, as `Agent` has its own. The name the parent
 * chose, the profile, the model the child really ran, its live state, and once
 * a turn has ended, how it ended. Icons from lucide, labels from i18n.
 *
 * A result row is the machine's (`server/services/subagent-wake.ts`): a `user`
 * row when it woke the chat, an `assistant` row when it could not. Either way
 * it is drawn as cards, never as the person's bubble.
 */
import type { ComponentType } from 'react';
import { Ban, Bot, CircleCheck, CircleStop, CircleX, Copy, Hash, MailX, SquareTerminal, Unplug, UserCog } from 'lucide-react';
import { useCopyWithToast, useObjectMenu } from '../Shared/ObjectMenu';
import { StatusIcon } from '../Board/atoms';
import { useT } from '../../hooks/useT';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { STATUS_ICON as TONE_ICON, STATUS_INK } from '../../lib/statusVisual';
import { useTerminalSessions } from '../../contexts/TopicsContext';
import type { SubagentResultCard, ToolCallDetail } from '../../types';
import type { SubagentResultBlock } from './machineRow';
import { buildToolDisplayLabel } from './toolDetail';
import { foregroundSpawnResult, reasonText, spawnCardState, spawnRefusal, useSubagentResult, type SpawnCardState } from './subagentResult';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { ChatMarkdown } from '../ChatMarkdown';
import { COMPACT_MD_CLS } from '../Board/constants';

const STATUS_ICON: Record<SubagentResultCard['status'], { icon: ComponentType<{ size?: number; className?: string }>; tone: string }> = {
  completed: { icon: CircleCheck, tone: STATUS_INK.ok },
  failed: { icon: CircleX, tone: STATUS_INK.danger },
  stopped: { icon: CircleStop, tone: STATUS_INK.danger },
  undelivered: { icon: MailX, tone: STATUS_INK.wait },
  lost: { icon: Unplug, tone: STATUS_INK.danger },
};

function openPane(agentId: string, name: string): void {
  window.dispatchEvent(new CustomEvent('topics:open-terminal-pane', { detail: { sessionId: agentId, name } }));
}

/** Profile and model, the two facts the parent chose or inherited. */
function Facts({ agentType, model }: { agentType?: string; model?: string }) {
  if (!agentType && !model) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-app-text-muted">
      {agentType && <span title={agentType} aria-label={agentType} className="flex flex-shrink-0" data-testid="subagent-profile"><UserCog size={12} /></span>}
      {model && <span className="flex-shrink-0 whitespace-nowrap" title={model} data-testid="subagent-model">{friendlyModelLabel(model)}</span>}
    </span>
  );
}

/** One ended turn: its status, why, and the child's words or the last line seen. */
export function SubAgentResultView({ card }: { card: SubagentResultCard }) {
  const tr = useT();
  const { icon: Icon, tone } = STATUS_ICON[card.status] ?? STATUS_ICON.failed;
  const reason = reasonText(tr, card.reason);
  const text = card.text.trim();
  const terminals = useTerminalSessions();
  const live = terminals.some((s) => s.id === card.agentId);
  const copy = useCopyWithToast();
  // «Open» only while the child's terminal exists (the same gate as the
  // spawn card's button); the words it reported are what one wants to copy.
  const resultMenu = useObjectMenu({
    label: card.name,
    testId: 'subagent-result-card-menu',
    items: [
      live && { id: 'open', label: tr('objectMenu.openSession'), icon: SquareTerminal, run: () => openPane(card.agentId, card.name) },
      !!text && { id: 'copy-text', label: tr('objectMenu.copyText'), icon: Copy, run: () => copy(text) },
      { id: 'copy-id', label: tr('objectMenu.copyId'), icon: Hash, run: () => copy(card.agentId), separated: live || !!text },
    ],
  });
  return (
    <div
      {...resultMenu.target}
      data-testid="subagent-result-card"
      data-agent-id={card.agentId}
      data-status={card.status}
      className="space-y-1 text-mini"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Bot size={12} className="flex-shrink-0 text-app-text-muted" />
        <span className="truncate font-medium text-app-text">{card.name}</span>
        <span title={tr(`chat.subagent.status.${card.status}`)} aria-label={tr(`chat.subagent.status.${card.status}`)} className="flex flex-shrink-0" data-testid="subagent-status"><Icon size={12} className={tone} /></span>
        {card.turn > 1 && <span className="flex-shrink-0 text-app-text-muted">{tr('chat.subagent.turn', { n: card.turn })}</span>}
        <span className="ml-auto" />
        <Facts agentType={card.agentType} model={card.model} />
      </div>
      {reason && <div className="italic text-app-text-muted">{reason}</div>}
      {card.status === 'completed'
        // The child's answer is markdown like any answer (CHAT-AGENTMSG-01): drawn raw, its
        // headings, lists and code read as punctuation.
        ? <div data-testid="sub-agent-result" className={`max-h-72 overflow-auto break-words rounded-lg bg-app-hover/40 px-3 py-2 text-compact text-app-text ${COMPACT_MD_CLS}`}>{text ? <ChatMarkdown components={{}}>{text}</ChatMarkdown> : tr('chat.subagent.noOutput')}</div>
        : text && (
          <div>
            <div className="text-app-text-muted">{tr('chat.subagent.lastSeen')}</div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words border-l-2 border-app-border pl-2 text-app-text-muted">{text}</pre>
          </div>
        )}
      {card.branch && <div className="font-mono text-app-text-muted">{card.branch}</div>}
      {resultMenu.menu}
    </div>
  );
}

/** A row of the chat that carries sub-agent results: one card each, no bubble. */
export function SubAgentResultRow({ messageId, block }: { messageId?: string; block: SubagentResultBlock }) {
  const tr = useT();
  // The late wake of a provider hold: its cards are already above, written when the results came.
  if (block.shown) {
    return (
      <div data-testid="subagent-result-row" data-shown="true" data-message-id={messageId} className="my-1 px-2 text-mini text-app-text-tertiary">
        {tr('chat.subagent.shownAfterHold', { names: block.results.map((r) => r.name).join(', ') })}
      </div>
    );
  }
  return (
    <div data-testid="subagent-result-row" data-message-id={messageId} title={tr('chat.subagent.rowTitle')} className="my-1 space-y-1 px-2">
      {block.results.map((card) => <SubAgentResultView key={`${card.agentId}:${card.turn}:${card.status}`} card={card} />)}
    </div>
  );
}

/** The live phase wears the card status glyph: the half pie, spinning. */
const SparkIcon = () => <SparkLoader size={12} activity="tool" className="flex-shrink-0" />;

const DoneIcon = () => <StatusIcon status="done" className="h-3 w-3 flex-shrink-0" />;

const PHASE_ICON: Record<SpawnCardState, { icon: ComponentType<{ size?: number; className?: string }>; className: string }> = {
  starting: { icon: SparkIcon, className: '' },
  'waiting-prompt': { icon: TONE_ICON.wait, className: STATUS_INK.wait },
  working: { icon: SparkIcon, className: '' },
  finished: { icon: DoneIcon, className: '' },
  ended: { icon: CircleStop, className: 'text-app-text-muted' },
  refused: { icon: Ban, className: STATUS_INK.danger },
};

/** The card of a `spawn_agent` call: who it started, and where that child is now. */
export function SpawnAgentCard({ detail, sessionKey, isRunning, isError, error }: {
  detail: Extract<ToolCallDetail, { type: 'sub_agent' }>;
  sessionKey?: string;
  isRunning?: boolean;
  isError?: boolean;
  /** The call's error, where an imported row keeps the refusal. */
  error?: string;
}) {
  const tr = useT();
  const terminals = useTerminalSessions();
  // A later turn's row wins; a foreground call's first result is only in its own answer.
  const rowResult = useSubagentResult(sessionKey, detail.agentId);
  const result = rowResult ?? foregroundSpawnResult(detail.result, detail.agentId);
  const live = detail.agentId ? terminals.find((s) => s.id === detail.agentId) ?? null : null;
  const refusal = spawnRefusal(detail, !!isError, error);
  const state = spawnCardState({ live, result, isRunning: !!isRunning, refused: refusal !== null });
  const { icon: Icon, className } = PHASE_ICON[state];
  const name = detail.name ?? result?.name ?? detail.description ?? tr('chat.subagent.title');
  const rowSummary = buildToolDisplayLabel(detail).summary;
  const openLabel = tr('chat.subagent.open');
  const copy = useCopyWithToast();
  // The child itself: open its terminal (the icon button's verb) and copy its
  // id. A right-click on the nested result card opens that card's own menu.
  const agentMenu = useObjectMenu({
    label: name,
    testId: 'spawn-agent-card-menu',
    items: [
      live && { id: 'open', label: openLabel, icon: SquareTerminal, run: () => openPane(live.id, name) },
      !!detail.agentId && { id: 'copy-id', label: tr('objectMenu.copyId'), icon: Hash, run: () => copy(detail.agentId!) },
    ],
  });
  return (
    <div {...agentMenu.target} className="space-y-1.5" data-testid="spawn-agent-card" data-state={state} data-agent-id={detail.agentId}>
      <div className="flex min-w-0 items-center gap-1.5 text-mini">
        <Icon size={12} className={`flex-shrink-0 ${className}`} />
        {/* The row above already says who it is: the name comes again only when
            it is a different one (the child's own, learned from its result). */}
        {name !== rowSummary && name !== tr('chat.subagent.title') && (
          <span className="truncate font-medium text-app-text" data-testid="spawn-agent-name">{name}</span>
        )}
        <span className="flex-shrink-0 text-app-text-secondary" data-testid="spawn-agent-phase">{tr(`chat.subagent.phase.${state}`)}</span>
        <span className="ml-auto" />
        <Facts agentType={detail.subAgentType} model={result?.model ?? detail.model} />
        {live && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); openPane(live.id, name); }}
            title={openLabel}
            aria-label={openLabel}
            className="flex-shrink-0 rounded p-0.5 text-app-text-muted hover:bg-app-hover hover:text-app-text"
          >
            <SquareTerminal size={12} />
          </button>
        )}
      </div>
      {detail.name && detail.description && <div className="line-clamp-2 text-mini text-app-text-muted">{detail.description}</div>}
      {state === 'refused' && refusal && (
        <pre data-testid="spawn-agent-refusal" className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-red-500/5 px-2 py-1.5 text-mini text-red-500">{refusal}</pre>
      )}
      {result && <SubAgentResultView card={result} />}
      {agentMenu.menu}
    </div>
  );
}
