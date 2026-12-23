/**
 * THE AGENTS ROW, next to Automations: the door to the always-on agents'
 * sessions (Jarvis, Visione…), which the sidebar no longer lists as projects.
 * Beside its glyph: how many sessions wait on you (the amber of every other
 * wait) and how many are at work; nothing when neither. It counts only the
 * always-on agents: «Agents and jobs» in the System menu counts more, and the
 * title says so.
 */
import { Bot } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useAgentGroups } from '@/state/agentGroups';
import { agentTotals } from '@/lib/agentSessions';
import { agentsWaitingText } from '@/lib/agentsWaitingText';
import { ROW_GLYPH, NAV_TILE_LABEL, NAV_TILE_BADGE, NAV_TILE_SIDE } from '@/lib/selectionStyles';
import { NotificationBadge } from '@/components/Shared/NotificationBadge';
import { TileCount, TileGlyph } from './TileCount';
import { DoorRow } from './DoorRow';

export function AgentsRow({ open, focused = false, onClose }: { open: boolean; focused?: boolean; onClose?: () => void }) {
  const tr = useT();
  const groups = useAgentGroups();
  // LAYOUT-USAB-05: the tile stays in the nav row with no agents configured,
  // so the three tiles keep one width and one set of axes (empty detail line).
  const { working, pending, waiting } = agentTotals(groups);
  const atWork = working > 0
    ? { n: working, tone: 'working' as const, text: tr('agents.working', { n: working }) }
    : pending > 0 ? { n: pending, tone: 'pending' as const, text: tr('agents.pending', { n: pending }) } : null;
  const words = [
    working > 0 ? tr('agents.working', { n: working }) : null,
    // The ones that wait on their own work: their own words.
    pending > 0 ? tr('agents.pending', { n: pending }) : null,
    waiting > 0 ? agentsWaitingText(waiting, tr) : null,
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
        {waiting > 0 && (
          <NotificationBadge count={waiting} variant="needsYou" title={agentsWaitingText(waiting, tr)} ariaLabel={agentsWaitingText(waiting, tr)} className={NAV_TILE_BADGE} testId="sidebar-agents-waiting" />
        )}
      </TileGlyph>
      <span className={NAV_TILE_LABEL} data-row-name="agents">{tr('agents.open')}</span>
      {/* The state in words, for the tooltip and a screen reader: the tile itself shows figures only. */}
      {words && <span data-testid="sidebar-agents-tail" className="sr-only">{words}</span>}
    </DoorRow>
  );
}
