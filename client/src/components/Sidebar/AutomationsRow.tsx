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
import { ROW_ACTION_BOX, ROW_GLYPH, ROW_GLYPH_SLOT, ROW_TRAIL, TAB_LABEL_TYPE } from '@/lib/selectionStyles';
import { DoorRow } from './DoorRow';
import { SEGNALE_ATTESA } from './chromeSignals';
import { useInboxBadge } from './Inbox';
import { FittingTail } from './FittingTail';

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
      testId="sidebar-automations"
      focused={focused}
      open={open}
      onOpen={() => window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'automations' } }))}
      onClose={onClose}
    >
      <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="glyph">
        <Workflow size={ROW_GLYPH} className="text-app-text-secondary" aria-hidden="true" />
      </span>
      {/* The name never yields: it is what the row IS. The tail gives way
          instead, sentence then bare number then nothing (FittingTail). */}
      <span className={`flex-shrink-0 whitespace-nowrap text-left ${TAB_LABEL_TYPE}`} data-row-name="automations">{tr('automations.open')}</span>
      {down ? (
        <FittingTail
          testId="sidebar-automations-tail"
          className={`${ROW_TRAIL} text-mini text-app-text-muted`}
          label={tr('automations.hubDown')}
          variants={[{ node: tr('automations.hubDown') }]}
        />
      ) : n !== null && n > 0 ? (
        <FittingTail
          testId="sidebar-automations-tail"
          className={`${ROW_TRAIL} text-mini tabular-nums ${SEGNALE_ATTESA}`}
          label={tr('automations.toFix', { n })}
          variants={[{ node: tr('automations.toFix', { n }) }, { node: String(n) }]}
        />
      ) : (
        <span data-testid="sidebar-automations-tail" className="min-w-0 flex-1" />
      )}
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
