/**
 * THE NAME OF THE SURFACE ON THE PHONE'S TOP ROW, where the desktop has its tab.
 * It does not activate, close or drag (the list switches surfaces): held, or
 * right clicked, it opens the sheet of the same tab from the bottom, minus the
 * layout (TABSHEET-04). The window draws it for a pane of its own, a project
 * for the pane in front inside it.
 */
import { useRef, useState, type ReactNode } from 'react';
import type { Pane } from '../../types';
import { useTopics } from '../../contexts/TopicsContext';
import { openContextMenuAt, useLongPress } from '../../hooks/useLongPress';
import { useT } from '../../hooks/useT';
import { browserTabLabel } from '../../lib/browserTabLabel';
import { getProjectLabel } from '../../lib/projectLabel';
import { tabRenameKey } from '../../lib/renamePane';
import { TITLE_LABEL } from '../../lib/selectionStyles';
import { endInlineRename, useInlineRename } from '../../state/inlineRename';
import { openTabSheet } from '../../state/tabSheet';
import { getPaneConfig } from '../../state/pane/adapters';
import { Menu } from '../Shared/Menu';
import { RenameField } from '../Shared/RenameField';
import { TabSheet, TAB_SHEET_ANCHOR_ATTR } from '../Shared/TabSheet';
import type { TabSheetActions } from '../Shared/tabSheetTypes';
import { TopicColorDot } from '../Shared/TopicColorDot';
import { BreadcrumbSeparator } from '../Shared/BreadcrumbTrail';
import { ProjectTabLead } from './TabSlot';
import { ProjectChoices } from './TitleTrail';

export function PhoneTitle({ pane, actions, leading }: { pane: Pane; actions: TabSheetActions; leading?: ReactNode }) {
  const tr = useT();
  const topics = useTopics();
  const longPress = useLongPress(openContextMenuAt, { enabled: true });
  const renameKey = tabRenameKey(pane.id);
  const save = useInlineRename(renameKey);
  const sheetKey = `title:${pane.id}`;
  const label = pane.type === 'browser' ? browserTabLabel(pane) : pane.title || getPaneConfig(pane.type).label;
  return (
    <div
      data-testid="mobile-pane-title"
      {...longPress.handlers}
      {...{ [TAB_SHEET_ANCHOR_ATTR]: '' }}
      tabIndex={-1}
      onContextMenu={(event) => {
        if (!(event.currentTarget as Node).contains(event.target as Node)) return;
        event.preventDefault();
        openTabSheet(sheetKey, 'commands');
      }}
      className="flex flex-1 items-center min-w-0 overflow-hidden outline-none"
    >
      {/* The chat's chosen colour, before its name: with no strip and the list
          in a drawer it would show nowhere on this screen (TOPIC-02). A default
          draws nothing. */}
      {pane.type === 'chat' && pane.topicId && <TopicColorDot color={topics[pane.topicId]?.color} className="mr-2" />}
      {leading}
      {save ? (
        <RenameField value={label} onSave={save} onDone={() => endInlineRename(renameKey)} ariaLabel={tr('tab.newName')} className="h-8 flex-1" />
      ) : (
        <span data-testid="mobile-pane-title-text" className={`min-w-0 ${TITLE_LABEL}`}>{label}</span>
      )}
      <TabSheet
        sheetKey={sheetKey}
        // The browser's own requests (⌘L, the dots) are answered by another
        // surface on the phone.
        listenToPane={false}
        target={{ pane, label, surface: 'title', focused: true, actions }}
      />
    </div>
  );
}

/** The project before the name, as its icon alone: the row's width goes to the name. */
export function PhoneProjectCrumb({ projectPath }: { projectPath: string }) {
  const tr = useT();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const name = getProjectLabel(projectPath);
  const label = tr('breadcrumb.beside', { name });
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        data-testid="cell-title-crumb"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className="tap-expand-y flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md app-no-drag"
      >
        <ProjectTabLead path={projectPath} onFill={false} />
      </button>
      <span className="mr-1 flex"><BreadcrumbSeparator size={12} /></span>
      <Menu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} testId="breadcrumb-menu" ariaLabel={label}>
        {open && <ProjectChoices projectPath={projectPath} close={() => setOpen(false)} />}
      </Menu>
    </>
  );
}
