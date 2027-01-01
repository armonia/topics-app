/**
 * THE NAME OF THE SURFACE ON THE PHONE'S TOP ROW, where the desktop has its tab.
 * It does not activate, close or drag (the list switches surfaces): held, or
 * right clicked, it opens the sheet of the same tab from the bottom, minus the
 * layout; the name of a page, tapped, becomes its address (TABSHEET-04). The
 * window draws it for a pane of its own, a project for the pane in front inside
 * it.
 */
import type { ReactNode } from 'react';
import type { Pane } from '../../types';
import { useTopics } from '../../contexts/TopicsContext';
import { openContextMenuAt, useLongPress } from '../../hooks/useLongPress';
import { useChannelLabel } from '../../hooks/useChannelLabel';
import { useT } from '../../hooks/useT';
import { NEW_TAB_LABEL, browserTabLabel } from '../../lib/browserTabLabel';
import { getProjectLabel, useProjectNames } from '../../lib/projectLabel';
import { tabRenameKey } from '../../lib/renamePane';
import { TITLE_LABEL } from '../../lib/selectionStyles';
import { endInlineRename, useInlineRename } from '../../state/inlineRename';
import { openTabSheet } from '../../state/tabSheet';
import { usePaneBack } from '../../state/paneBack';
import { hasPathField } from '../../lib/tabPathField';
import { FolderTabWords } from '../Shared/FolderTabWords';
import { getPaneConfig } from '../../state/pane/adapters';
import { RenameField } from '../Shared/RenameField';
import { TabSheet, TAB_SHEET_ANCHOR_ATTR } from '../Shared/TabSheet';
import { prefetchTabSheet } from '../Shared/tabSheetLazy';
import type { TabSheetActions } from '../Shared/tabSheetTypes';
import { TopicColorDot } from '../Shared/TopicColorDot';
import { BreadcrumbSegment, BreadcrumbSeparator } from '../Shared/BreadcrumbTrail';
import { ProjectTabLead } from './TabSlot';
import { chatLabel } from '../../lib/chatLabel';
import { ProjectChoices } from './TitleTrail';

export function PhoneTitle({ pane, actions, leading }: { pane: Pane; actions: TabSheetActions; leading?: ReactNode }) {
  const tr = useT();
  const topics = useTopics();
  const longPress = useLongPress(openContextMenuAt, { enabled: true });
  const renameKey = tabRenameKey(pane.id);
  const page = usePaneBack(pane.id);
  const save = useInlineRename(renameKey);
  const sheetKey = `title:${pane.id}`;
  const channelLabel = useChannelLabel();
  const raw = pane.type === 'browser' ? browserTabLabel(pane) : (pane.type === 'channel' && channelLabel) || (pane.type === 'chat' ? chatLabel(pane.title, tr) : pane.title) || getPaneConfig(pane.type).label;
  const label = pane.type === 'browser' && raw === NEW_TAB_LABEL ? tr('newTab.title') : raw;
  const hasAddress = ((pane.type === 'browser' && raw !== NEW_TAB_LABEL) || hasPathField(pane)) && !save;
  return (
    <div
      data-testid="mobile-pane-title"
      {...longPress.handlers}
      {...{ [TAB_SHEET_ANCHOR_ATTR]: '' }}
      tabIndex={-1}
      // The field is a lazy chunk, and iOS opens the keyboard only if it is
      // there within the tap: read ahead as the finger lands.
      onPointerDown={hasAddress ? prefetchTabSheet : undefined}
      onClick={(event) => {
        if (longPress.consumeClick() || !hasAddress) return;
        // The project before the name is a button of its own.
        if (!(event.currentTarget as Node).contains(event.target as Node) || (event.target as Element).closest('button')) return;
        openTabSheet(sheetKey, 'address');
      }}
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
        <span data-testid="mobile-pane-title-text" className={`min-w-0 ${TITLE_LABEL}`}>{page ? page.title : pane.type === 'home-files' ? <FolderTabWords name={label} /> : label}</span>
      )}
      {page?.detail && <span data-testid="mobile-pane-title-detail" className="ml-2 shrink-0 text-compact tabular-nums text-app-text-secondary">{page.detail}</span>}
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
  useProjectNames();
  return (
    <span data-testid="cell-title-crumb" className="mr-1 flex flex-shrink-0 items-center">
      <BreadcrumbSegment
        label={getProjectLabel(projectPath)}
        icon={<ProjectTabLead path={projectPath} onFill={false} titled />}
        menu={(close) => <ProjectChoices projectPath={projectPath} close={close} />}
        className="tap-expand-y flex h-8 w-8 items-center justify-center rounded-md"
      />
      <BreadcrumbSeparator size={12} />
    </span>
  );
}
