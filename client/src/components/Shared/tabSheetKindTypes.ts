/**
 * What the kind of a tab adds to the common shape of its sheet
 * (`tabSheetEntries`): the icons of the top row and the rows under the search.
 * A module of its own so the shape and the binders of each kind share it
 * without importing each other.
 */
import type { SheetEntry, SheetGesture, TabSheetKind } from './tabSheetEntries';

export interface KindCommands {
  /** A file, a folder, a project: not told apart by the common commands. */
  kind?: TabSheetKind;
  /** The kind's own search, where the pane registers none. */
  find?: () => void;
  /** Icons at the start of the top row, before the tab's own. */
  kindStart?: SheetGesture[];
  /** Icons at the end of the top row: what the tab hands out. */
  kindEnd?: SheetGesture[];
  /** The rows of this kind, after the search. */
  kindRows?: SheetEntry[];
  /** A working chat. */
  stopTurn?: () => void;
  /** A terminal session. */
  reloadSession?: () => void;
  chatSettings?: () => void;
  /** «Delete forever» of the chat in this tab; it asks before doing anything. */
  deleteChat?: () => void;
}
