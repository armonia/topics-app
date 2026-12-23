import { useT } from '../../hooks/useT';
import { usePendingActionStatus, type PendingActionStatus } from '../../contexts/PendingActionContext';
import { PendingActionRing } from '../Shared/PendingActionRing';
import { PendingActionProgressOverlay } from '../Shared/PendingActionProgressOverlay';
import { Archive } from 'lucide-react';
import { ROW_ACTION_BOX, ROW_ACTION_GLYPH } from '@/lib/selectionStyles';
import { useShiftHeld } from '../../hooks/useShiftHeld';
import { Button } from '../../ui/primitives/Button';

/**
 * The command of a row that stands for a tab, for the kinds whose row has no
 * archive of its own (project, terminal, browser, utility page): the circle
 * closes an open tab. A closed row has NO command at rest (10/12, the owner:
 * the circle means «done, close it», and a closed tab has nothing left to
 * close): it is archived from its right-click menu, or from the archive glyph
 * that appears while Shift is held. Both run the 3 s countdown of the strip,
 * under the keys `close-tab:<pane>` and `forget-closed:<pane>`, and while the
 * countdown runs the circle stays, because it is the undo.
 */
export function TabStateRing({ paneId, name, onCloseTab, onForgetClosed, status: given, glyphSize = ROW_ACTION_GLYPH }: {
  paneId: string;
  name: string;
  onCloseTab?: () => void;
  onForgetClosed?: () => void;
  /** The countdown, when the caller already reads it (TabStateRail). */
  status?: PendingActionStatus | null;
  /** The circle's own size; the button around it keeps its full target. */
  glyphSize?: number;
}) {
  const tr = useT();
  const own = usePendingActionStatus(given === undefined ? tabStateKey(paneId, !!onCloseTab) : null);
  const status = given === undefined ? own : given;
  const label = onCloseTab ? tr('sidebar.closeTab') : tr('sidebar.archiveRow');
  if (!onCloseTab && !status) {
    return onForgetClosed ? <ClosedRowArchive label={`${label} ${name}`} onArchive={onForgetClosed} testId="row-archive-closed" /> : null;
  }
  return (
    <PendingActionRing
      status={status}
      size={glyphSize}
      boxClassName={ROW_ACTION_BOX}
      onIdleClick={onCloseTab ?? onForgetClosed}
      idleTitle={label}
      idleAriaLabel={`${label} ${name}`}
      pendingTitle={tr('sidebar.undoPending')}
      pendingAriaLabel={`${tr('sidebar.undoPending')} ${name}`}
      testId={onCloseTab ? 'row-close-tab' : 'row-archive-closed'}
    />
  );
}

/**
 * The archive command of a closed row: drawn only while Shift is held, as the
 * archive glyph (not the circle). The span stops the click, because the row
 * around it opens the tab on a click.
 */
export function ClosedRowArchive({ label, onArchive, testId }: { label: string; onArchive: () => void; testId: string }) {
  const shift = useShiftHeld();
  if (!shift) return null;
  return (
    <span className="contents" onClick={(e) => e.stopPropagation()}>
      <Button variant="ghost" icon={Archive} title={label} testId={testId} onClick={onArchive} className={`${ROW_ACTION_BOX} tap-expand-y !px-0 !gap-0 rounded-full`}>
        <span className="sr-only">{label}</span>
      </Button>
    </span>
  );
}

/** The key the circle counts down under: closing an open tab, archiving a closed row. */
// eslint-disable-next-line react-refresh/only-export-components -- the key belongs with the circle that counts under it
export function tabStateKey(paneId: string, open: boolean): string {
  return open ? `close-tab:${paneId}` : `forget-closed:${paneId}`;
}

/**
 * The circle in its rail, as a chat row has it: lit while it counts down
 * (`data-pending` keeps the rail on screen when the pointer leaves, so the
 * cancel stays where it was pressed) and the row's left-to-right fill under it.
 * Archiving a closed terminal, browser or page showed only the circle turning
 * into a check (26/11: "when I archive a tab there is still no animation
 * at all"). Render it as a direct child of the row's card: the fill
 * is absolute, and the card is what it fills.
 */
export function TabStateRail({ className, ...ring }: {
  className: string;
  glyphSize?: number;
  paneId: string;
  name: string;
  onCloseTab?: () => void;
  onForgetClosed?: () => void;
}) {
  const status = usePendingActionStatus(tabStateKey(ring.paneId, !!ring.onCloseTab));
  const shift = useShiftHeld();
  // A closed row at rest has no command, so no rail: an empty rail would still
  // fade the quiet signals under it on hover, for nothing.
  if (!ring.onCloseTab && !status && !shift) return null;
  return (
    <>
      {status && <PendingActionProgressOverlay status={status} />}
      <span className={className} data-pending={status ? 'true' : undefined}>
        <TabStateRing {...ring} status={status} />
      </span>
    </>
  );
}
