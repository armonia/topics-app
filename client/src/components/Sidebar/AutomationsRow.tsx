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
import { sidebarRowCard, ROW_ACTION_BOX, ROW_GLYPH, NAV_TILE, NAV_TILE_LABEL } from '@/lib/selectionStyles';
import { SEGNALE_ATTESA } from './chromeSignals';
import { useInboxBadge } from './Inbox';

export function AutomationsRow({ open }: { open: boolean }) {
  const tr = useT();
  const present = useHubEverRead();
  const entry = useHubLive().automations;
  const n = present && entry?.data !== undefined ? toFixCount(entry.data) : null;
  const down = present && entry?.error !== undefined;
  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={open}
      data-testid="sidebar-automations"
      title={tr('automations.open')}
      aria-label={tr('automations.open')}
      onClick={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'automations' } }))}
      className={`${NAV_TILE} ${sidebarRowCard({ focused: open, inline: true })}`}
    >
      <span className="relative flex">
        <Workflow size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />
        {/* How many need fixing, on the glyph's corner so it survives the
            icon-only tile of a narrow column. The sentence is the title and,
            for a screen reader, the text. */}
        {(down || (n !== null && n > 0)) && (
          <span
            data-testid="sidebar-automations-tail"
            title={down ? tr('automations.hubDown') : tr('automations.toFix', { n: n! })}
            className={`absolute -right-2 -top-1.5 text-mini tabular-nums leading-none ${down ? 'text-app-text-muted' : SEGNALE_ATTESA}`}
          >
            <span aria-hidden="true">{down ? '!' : n}</span>
            <span className="sr-only">{down ? tr('automations.hubDown') : tr('automations.toFix', { n: n! })}</span>
          </span>
        )}
      </span>
      <span className={NAV_TILE_LABEL} data-row-name="automations">{tr('automations.open')}</span>
    </button>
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
