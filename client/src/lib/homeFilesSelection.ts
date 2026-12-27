/**
 * What is selected in a list of files, and how the pointer and the keys change
 * it: the rules every file manager shares, apart from the drawing.
 */
export interface Selection {
  selected: ReadonlySet<string>;
  /** Where a range starts. */
  anchor: number;
  /** The row the keys move from. -1: none yet. */
  cursor: number;
}

export const NOTHING: Selection = { selected: new Set(), anchor: -1, cursor: -1 };

export type SelectMode = 'only' | 'extend' | 'toggle';

export function select(rows: readonly string[], now: Selection, to: number, mode: SelectMode = 'only'): Selection {
  const row = rows[to];
  if (row === undefined) return now;
  if (mode === 'extend' && now.anchor >= 0) {
    const [from, until] = now.anchor < to ? [now.anchor, to] : [to, now.anchor];
    return { selected: new Set(rows.slice(from, until + 1)), anchor: now.anchor, cursor: to };
  }
  if (mode === 'toggle') {
    const selected = new Set(now.selected);
    if (!selected.delete(row)) selected.add(row);
    return { selected, anchor: to, cursor: to };
  }
  return { selected: new Set([row]), anchor: to, cursor: to };
}

export const selectAll = (rows: readonly string[], now: Selection): Selection =>
  ({ selected: new Set(rows), anchor: 0, cursor: Math.max(0, now.cursor) });

/** After the list changed: what is still there stays selected, the rest is forgotten. */
export function keep(rows: readonly string[], now: Selection): Selection {
  if (now.selected.size === 0) return NOTHING;
  const index = new Map(rows.map((row, i) => [row, i]));
  const kept = [...now.selected].filter((row) => index.has(row));
  if (kept.length === 0) return NOTHING;
  const cursor = index.get(kept.at(-1)!)!;
  return { selected: new Set(kept), anchor: cursor, cursor };
}

export type FileCommand =
  | 'open' | 'up' | 'rename' | 'trash' | 'undo' | 'copy' | 'paste' | 'moveHere' | 'duplicate' | 'newFolder'
  | 'selectAll' | 'preview' | 'back' | 'forward' | 'hidden' | 'search' | 'clear';

type Key = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/**
 * The command of a key, as the file manager of THIS system names it: on macOS
 * Return renames and ⌘↓ opens, elsewhere Return opens and F2 renames.
 */
export function commandOf(e: Key, mac: boolean): FileCommand | null {
  const main = mac ? e.metaKey : e.ctrlKey;
  const other = mac ? e.ctrlKey : e.metaKey;
  if (other) return null;
  if (e.key === 'Escape') return 'clear';
  if (e.key === ' ' && !main && !e.altKey) return 'preview';
  if (e.key === 'F2') return 'rename';
  if (e.key === 'Enter' && !main) return mac ? 'rename' : 'open';
  if (mac ? main && (e.key === 'Backspace' || e.key === 'Delete') : e.key === 'Delete') return 'trash';
  if (mac ? main && e.key === 'ArrowUp' : e.altKey && e.key === 'ArrowUp') return 'up';
  if (mac && main && e.key === 'ArrowDown') return 'open';
  if (!mac && e.altKey && e.key === 'ArrowLeft') return 'back';
  if (!mac && e.altKey && e.key === 'ArrowRight') return 'forward';
  if (!main) return null;
  // By the key's place: with Option held, macOS turns the letter into another character.
  if (e.code === 'KeyV') return mac && e.altKey ? 'moveHere' : e.altKey ? null : 'paste';
  if (e.altKey) return null;
  if (e.shiftKey) return e.code === 'KeyN' ? 'newFolder' : e.code === 'Period' ? 'hidden' : null;
  switch (e.code) {
    case 'KeyO': return 'open';
    case 'KeyA': return 'selectAll';
    case 'KeyC': return 'copy';
    case 'KeyD': return 'duplicate';
    case 'KeyZ': return 'undo';
    case 'KeyF': return 'search';
    case 'BracketLeft': return 'back';
    case 'BracketRight': return 'forward';
    default: return null;
  }
}
