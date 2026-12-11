/**
 * THE AGENTS ROW, next to Automations: the door to the always-on agents'
 * sessions (Jarvis, Visione…), which the sidebar no longer lists as projects.
 * Its tail says how many sessions are at work and how many wait on you, with
 * the amber dot of every other wait; nothing when neither. It counts only the
 * always-on agents: «Agents and jobs» in the System menu counts more, and the
 * title says so.
 */
import { Bot } from 'lucide-react';
import { useT } from '@/hooks/useT';
import { useAgentGroups } from '@/state/agentGroups';
import { agentTotals } from '@/lib/agentSessions';
import { agentsWaitingText } from '@/lib/agentsWaitingText';
import { sidebarRowCard, ROW_GLYPH, NAV_TILE, NAV_TILE_LABEL } from '@/lib/selectionStyles';
import { STATUS_DOT, STATUS_INK } from '@/lib/statusVisual';

export function AgentsRow({ open }: { open: boolean }) {
  const tr = useT();
  const groups = useAgentGroups();
  if (groups.length === 0) return null;
  const { working, waiting } = agentTotals(groups);
  const status = [working > 0 ? tr('agents.working', { n: working }) : '', waiting > 0 ? agentsWaitingText(waiting, tr) : ''].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={open}
      data-testid="sidebar-agents"
      title={status ? `${tr('agents.rowTitle')} · ${status}` : tr('agents.rowTitle')}
      aria-label={tr('agents.open')}
      onClick={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'agents' } }))}
      className={`${NAV_TILE} ${sidebarRowCard({ focused: open, inline: true })}`}
    >
      <span className="relative flex">
        <Bot size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />
        {(working > 0 || waiting > 0) && (
          <span className={`absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full ${waiting > 0 ? STATUS_DOT.wait : STATUS_DOT.working}`} aria-hidden="true" />
        )}
      </span>
      <span className={`${NAV_TILE_LABEL} ${waiting > 0 ? STATUS_INK.wait : ''}`}>{tr('agents.open')}</span>
    </button>
  );
}
