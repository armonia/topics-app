/**
 * THE AUTOMATIONS ROW (hub-smistamento, HUBBR-14), above the Board.
 *
 * The automations are the hub section almost every link points to, so they
 * get a row of their own at the top of the column, the same card as the
 * Board's. It is always there: without the usage hub it opens the self-check
 * alone, and its tail stays empty.
 * Its tail says how many need fixing, the broken ones plus the ones waiting
 * on you (the hub's `needsYou + broken`), in amber, and nothing when all is in
 * order: the «ok» ones are never counted. When the hub stops answering after
 * it was read, the row stays and says so.
 */
import { Bell, Workflow } from 'lucide-react';
import { OPEN_INBOX_EVENT } from '@/lib/inboxEvents';
import { NotificationBadge } from '@/components/Shared/NotificationBadge';
import { useHubEverRead, useHubLive } from '@/state/hubLive';
import { useT } from '@/hooks/useT';
import { toFixCount } from '@/lib/automations';
import { ROW_ACTION_BOX, ROW_GLYPH } from '@/lib/selectionStyles';
import { NAV_TILE_LABEL, NAV_TILE_BADGE } from '@/lib/navTileStyles';
import { DoorRow } from './DoorRow';
import { TileCount, TileGlyph } from './TileCount';
import { useInboxBadge } from './Inbox';

export function AutomationsRow({ open, focused = false, onClose }: { open: boolean; focused?: boolean; onClose?: () => void }) {
  const tr = useT();
  const present = useHubEverRead();
  const entry = useHubLive().automations;
  const n = present && entry?.data !== undefined ? toFixCount(entry.data) : null;
  const down = present && entry?.error !== undefined;
  return (
    <DoorRow
      paneId="__automations__"
      name={tr('automations.open')}
      ariaLabel={tr('automations.open')}
      testId="sidebar-automations"
      title={down ? tr('automations.hubDown') : tr('automations.open')}
      focused={focused}
      open={open}
      tile
      onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'automations' } }))}
      onClose={onClose}
    >
      <TileGlyph glyph={<Workflow size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />}>
        {/* How many need fixing, the DS badge hung beside the glyph's corner
            (NAV_TILE_BADGE), never over it: it survives the icon-only tile of a
            narrow column. The sentence is the title and the a11y name. */}
        {!down && n !== null && n > 0 && (
          <NotificationBadge
            count={n}
            title={tr('automations.toFix', { n })}
            ariaLabel={tr('automations.toFix', { n })}
            className={NAV_TILE_BADGE}
            testId="sidebar-automations-tail"
          />
        )}
        {/* Hub down: a mark where the figure would be, the sentence in its tooltip. */}
        {down && (
          <TileCount tone="wait" testId="sidebar-automations-down" title={tr('automations.hubDown')} className={NAV_TILE_BADGE}>
            !
          </TileCount>
        )}
      </TileGlyph>
      <span className={NAV_TILE_LABEL} data-row-name="automations">{tr('automations.open')}</span>
    </DoorRow>
  );
}

/**
 * The phone's header for the Automations view: the pane's glyph before its
 * name, and the bell on the right. On the phone the bell lives on the list,
 * which is behind the pane; this one opens the same sheet (the inbox event)
 * and carries the same number and name as that bell (`useInboxBadge`), so the
 * badge always counts what the sheet lists.
 */
export function AutomationsPhoneGlyph() {
  return <Workflow size={16} className="mr-2 flex-shrink-0 text-app-text-secondary" aria-hidden="true" />;
}

export function AutomationsPhoneBell() {
  const tr = useT();
  const { badge, label, variant } = useInboxBadge();
  return (
    <button
      type="button"
      data-testid="automations-phone-bell"
      aria-label={label}
      title={tr('inbox.title')}
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_INBOX_EVENT))}
      className={`relative ml-auto mr-1.5 ${ROW_ACTION_BOX} tap-expand-y flex-shrink-0 flex items-center justify-center rounded text-app-text-muted hover:text-app-text hover:bg-app-hover transition-colors app-no-drag`}
    >
      <Bell size={16} aria-hidden="true" />
      <NotificationBadge count={badge.count} variant={variant} ariaLabel={label} className="absolute -top-1 -right-1" testId="automations-phone-bell-count" />
    </button>
  );
}
