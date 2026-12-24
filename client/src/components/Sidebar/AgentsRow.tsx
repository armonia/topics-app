/**
 * THE AGENTS ROW, above the Board: the one door to who works for you, what
 * starts on its own and the channels. Always there, also with no agent. Beside
 * its glyph: how many things wait on you or need a look (chats that wait, the
 * hub's `needsYou + broken`) and how many sessions are at work; nothing when
 * neither. When the hub stops answering after it was read, the row says so.
 */
import { Bell, Bot } from 'lucide-react';
import { OPEN_INBOX_EVENT } from '@/lib/inboxEvents';
import { useHubEverRead, useHubLive } from '@/state/hubLive';
import { toFixCount } from '@/lib/automations';
import { useT } from '@/hooks/useT';
import { useAgentGroups } from '@/state/agentGroups';
import { agentTotals } from '@/lib/agentSessions';
import { agentsWaitingText } from '@/lib/agentsWaitingText';
import { ROW_ACTION_BOX, ROW_GLYPH, NAV_TILE_LABEL, NAV_TILE_BADGE, NAV_TILE_SIDE } from '@/lib/selectionStyles';
import { NotificationBadge } from '@/components/Shared/NotificationBadge';
import { TileCount, TileGlyph } from './TileCount';
import { DoorRow } from './DoorRow';
import { useInboxBadge } from './Inbox';

export function AgentsRow({ open, focused = false, onClose }: { open: boolean; focused?: boolean; onClose?: () => void }) {
  const tr = useT();
  const groups = useAgentGroups();
  const present = useHubEverRead();
  const automations = useHubLive().automations;
  const toFix = present && automations?.data !== undefined ? toFixCount(automations.data) ?? 0 : 0;
  const down = present && automations?.error !== undefined;
  const { working, pending, waiting } = agentTotals(groups);
  const atWork = working > 0
    ? { n: working, tone: 'working' as const, text: tr('agents.working', { n: working }) }
    : pending > 0 ? { n: pending, tone: 'pending' as const, text: tr('agents.pending', { n: pending }) } : null;
  const look = [waiting > 0 ? agentsWaitingText(waiting, tr) : null, toFix > 0 ? tr('automations.toFix', { n: toFix }) : null].filter(Boolean).join(' · ');
  const words = [
    working > 0 ? tr('agents.working', { n: working }) : null,
    // The ones that wait on their own work: their own words.
    pending > 0 ? tr('agents.pending', { n: pending }) : null,
    waiting > 0 ? agentsWaitingText(waiting, tr) : null,
    toFix > 0 ? tr('automations.toFix', { n: toFix }) : null,
    down ? tr('automations.hubDown') : null,
  ].filter(Boolean).join(' · ');
  return (
    <DoorRow
      paneId="__agents__"
      name={tr('agents.open')}
      ariaLabel={tr('agents.open')}
      testId="sidebar-agents"
      title={words ? `${tr('agents.rowTitle')} · ${words}` : tr('agents.rowTitle')}
      focused={focused}
      open={open}
      tile
      onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'agents' } }))}
      onClose={onClose}
    >
      <TileGlyph glyph={<Bot size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />}>
        {atWork && (
          <TileCount tone={atWork.tone} state={atWork.tone} testId="sidebar-agents-work" title={atWork.text} className={NAV_TILE_SIDE}>
            {atWork.n}
          </TileCount>
        )}
        {waiting + toFix > 0 && (
          <NotificationBadge count={waiting + toFix} variant="needsYou" title={look} ariaLabel={look} className={NAV_TILE_BADGE} testId="sidebar-agents-waiting" />
        )}
      </TileGlyph>
      <span className={NAV_TILE_LABEL} data-row-name="agents">{tr('agents.open')}</span>
      {/* The state in words, for the tooltip and a screen reader: the tile itself shows figures only. */}
      {words && <span data-testid="sidebar-agents-tail" className="sr-only">{words}</span>}
    </DoorRow>
  );
}

/**
 * The phone's header for Agents: the pane's glyph before its name, and the bell
 * on the right. On the phone the bell lives on the list, which is behind the
 * pane; this one opens the same sheet and carries the same number and name.
 */
export function AgentsPhoneGlyph() {
  return <Bot size={16} className="mr-2 flex-shrink-0 text-app-text-secondary" aria-hidden="true" />;
}

export function AgentsPhoneBell() {
  const tr = useT();
  const { badge, label, variant } = useInboxBadge();
  return (
    <button
      type="button"
      data-testid="agents-phone-bell"
      aria-label={label}
      title={tr('inbox.title')}
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_INBOX_EVENT))}
      className={`relative ml-auto mr-1.5 ${ROW_ACTION_BOX} tap-expand-y flex-shrink-0 flex items-center justify-center rounded text-app-text-muted hover:text-app-text hover:bg-app-hover transition-colors app-no-drag`}
    >
      <Bell size={16} aria-hidden="true" />
      <NotificationBadge count={badge.count} variant={variant} ariaLabel={label} className="absolute -top-1 -right-1" testId="agents-phone-bell-count" />
    </button>
  );
}
