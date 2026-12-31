/**
 * THE NAME OF THE MAC'S FILES' TAB IS WHERE IT IS (TABSHEET-01): the folder on
 * screen, written from the home folder; the page's own name at home or before
 * the pane has said.
 */
import { usePaneSheetChrome } from '../../state/paneSheetChrome';

export function FolderTabWords({ name }: { name: string }) {
  const lent = usePaneSheetChrome('home-files');
  const inside = lent?.kind === 'folder' && lent.folder.startsWith(lent.home) ? lent.folder.slice(lent.home.length + 1) : '';
  return <>{inside || name}</>;
}
