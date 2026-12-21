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
import { ROW_GLYPH, NAV_TILE_LABEL, NAV_TILE_DETAIL } from '@/lib/selectionStyles';
import { DoorRow } from './DoorRow';
import { STATUS_DOT, STATUS_INK } from '@/lib/statusVisual';

export function AgentsRow({ open, focused = false, onClose }: { open: boolean; focused?: boolean; onClose?: () => void }) {
  const tr = useT();
  const groups = useAgentGroups();
  if (groups.length === 0) return null;
  const { working, pending, waiting } = agentTotals(groups);
  return (
    <DoorRow
      paneId="__agents__"
      name={tr('agents.open')}
      ariaLabel={tr('agents.open')}
      testId="sidebar-agents"
      title={tr('agents.rowTitle')}
      focused={focused}
      open={open}
      tile
      onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'agents' } }))}
      onClose={onClose}
    >
      <Bot size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />
      <span className={NAV_TILE_LABEL} data-row-name="agents">{tr('agents.open')}</span>
      {/* The state in words, as the row said it on main: under the name in a tile. */}
      <span data-testid="sidebar-agents-tail" className={`${NAV_TILE_DETAIL} text-mini tabular-nums`}>
        {working > 0 ? <span className={STATUS_INK.working}>{tr('agents.working', { n: working })}</span> : null}
        {working > 0 && pending > 0 ? <span className="text-app-text-muted"> · </span> : null}
        {/* The ones that wait on their own work: their own words, in indigo. */}
        {pending > 0 ? <span className={STATUS_INK.pending}>{tr('agents.pending', { n: pending })}</span> : null}
        {(working > 0 || pending > 0) && waiting > 0 ? <span className="text-app-text-muted"> · </span> : null}
        {waiting > 0 ? (
          <span className={`inline-flex items-center gap-1 ${STATUS_INK.wait}`}>
            <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT.wait}`} aria-hidden="true" />
            {agentsWaitingText(waiting, tr)}
          </span>
        ) : null}
      </span>
    </DoorRow>
  );
}
