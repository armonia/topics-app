import { useRef } from 'react';
import type React from 'react';
import type { Pane } from '../../state/pane/types';
import { hasPathField } from '../../lib/tabPathField';
import { getBrowserPaneChrome } from '../../state/browserPaneChrome';
import { openTabSheet } from '../../state/tabSheet';

/**
 * CLICK THE TAB AND ITS ADDRESS IS EDITED THERE (`TabAddressField`), a file's
 * path too. Only on the tab you are already looking at: the first click on
 * another tab still means "bring me there", and the second of a double click on
 * it is a rename. On this one the second click is the field's: a word. The
 * project's piece of a title is no tab: its click shows the other projects
 * (LAYOUT-TITLE-02).
 */
export function useTabFieldGesture(longPress: { consumeClick: () => boolean }) {
  /** The tab whose address the last click asked for: its double click is not a rename. */
  const asked = useRef<string | null>(null);
  const fieldOf = (pane: Pane, { active, isNewTab, crumb }: { active: boolean; isNewTab: boolean; crumb: boolean }) => {
    const pathTab = hasPathField(pane) && !crumb;
    const isField = pathTab || (pane.type === 'browser' && !isNewTab);
    // Read at the time of the gesture: the page lends its commands after this render.
    const opener = () => (!isField || !active ? undefined
      : pathTab ? () => openTabSheet(pane.id, 'address')
        : getBrowserPaneChrome(pane.id)?.commands.editAddress);
    const onClick = isField && active
      ? (e: React.MouseEvent) => {
        const edit = opener();
        if (!edit) return;
        e.stopPropagation();
        if (e.detail > 1 || longPress.consumeClick()) return;
        asked.current = pane.id;
        edit();
      }
      : undefined;
    return { pathTab, isField, opener, onClick };
  };
  return { asked, fieldOf };
}
