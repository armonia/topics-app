/**
 * WHICH TABS WRITE A PATH THAT CAN BE EDITED IN PLACE (TABSHEET-01): a file of
 * a project (not its diff, whose name is not its path), the folder of the
 * Mac's files, a project. A browser tab has its address, the others a name.
 */
import type { Pane } from '../types';

export function hasPathField(pane: Pane): boolean {
  if (pane.type === 'file') return !!pane.filePath && !pane.diff;
  if (pane.type === 'project') return !!pane.projectPath;
  return pane.type === 'home-files';
}

/** The key a pane lends its state under (`state/paneSheetChrome`): the Mac's files are one page. */
export function sheetChromeKey(pane: Pane): string {
  return pane.type === 'home-files' ? 'home-files' : pane.id;
}
