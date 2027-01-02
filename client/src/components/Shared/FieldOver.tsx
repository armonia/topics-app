/**
 * The new-tab field over the page: ⌘K, ⌘P and ⇧⌘P (NEWTAB-ARC-06). The same
 * component as in a tab, so the rows, their order and their words cannot differ;
 * what is chosen opens in a tab of its own and this closes.
 */
import { useEffect, useMemo, useRef } from 'react';
import { MODAL_LAYER, MODAL_PANEL, MODAL_VEIL } from '../../lib/modalStyles';
import { useExitGhost } from '../../lib/exitGhost';
import { fieldDrawn } from '../../lib/fieldOnScreen';
import { fieldDoors } from '../../lib/newTabLaunch';
import { dropDraft, keptText, noteCleared } from '../../lib/newTabDraft';
import { useMobile } from '../../hooks/useMobile';
import { useModalDialog } from '../../hooks/useModalDialog';
import { useT } from '../../hooks/useT';
import { NewTabPage, type FieldScope } from '../Browser/NewTabPage';
import { DoorSheet, DoorSheetHeader } from './DoorSheet';

const SEAT = 'field-over';

export function FieldOver({ scope, projectPath, roots, onClose }: {
  scope: FieldScope | null;
  /** The project in front: a chat is born there, its files and scripts are named. */
  projectPath?: string;
  /** Where ⌘P looks: the project in front, then the open ones. */
  roots: readonly string[];
  onClose: () => void;
}) {
  const tr = useT();
  const { isMobile } = useMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // The field takes the caret itself, before the first paint.
  useModalDialog({ open: true, onClose, panelRef });
  useExitGhost(rootRef, true, 'modal');
  useEffect(fieldDrawn, []);
  // It opens empty every time; undo in the field gives back what was in it.
  useEffect(() => () => { noteCleared(keptText(SEAT)); dropDraft(SEAT); }, []);
  const seat = useMemo(() => ({ paneId: SEAT, elsewhere: onClose }), [onClose]);
  const over = useMemo(() => ({ scope, roots, onClose }), [scope, roots, onClose]);
  const field = <NewTabPage key={scope ?? 'all'} seat={seat} over={over} projectPath={projectPath} onNavigate={(url) => { onClose(); fieldDoors().openUrl(url); }} />;
  return (
    <div
      ref={rootRef}
      data-testid="command-palette"
      data-scope={scope ?? 'all'}
      className={`fixed inset-x-0 top-(--visible-top) bottom-(--visible-bottom) ${MODAL_LAYER} flex items-start justify-center pt-[calc(var(--visible-h)*0.12)]`}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={tr('palette.sheetTitle')}
    >
      <div className={isMobile ? 'fixed inset-0 bg-scrim modal-backdrop-enter' : MODAL_VEIL} data-testid="command-palette-veil" aria-hidden="true" />
      {isMobile ? (
        <DoorSheet panelRef={panelRef} ariaLabel={tr('palette.sheetTitle')} testId="command-palette-sheet" onClick={(e) => e.stopPropagation()}>
          <DoorSheetHeader title={tr('palette.sheetTitle')} onClose={onClose} closeLabel={tr('common.close')} />
          {field}
        </DoorSheet>
      ) : (
        // One height whatever it lists: sized by its rows the card would jump at every key.
        <div ref={panelRef} className={`relative mx-4 flex h-5/6 max-h-160 w-full max-w-178 flex-col ${MODAL_PANEL}`} onClick={(e) => e.stopPropagation()}>
          {field}
        </div>
      )}
    </div>
  );
}
