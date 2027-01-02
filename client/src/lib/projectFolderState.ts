/**
 * Open or closed, per project, across reloads: as the person left it (LAYOUT-50, TOPIC-FOLDER-01).
 *
 * A project nobody touched follows its open pane. Rebuilt from the panes alone, one shut by hand
 * opened again at the next tab and at every reload. Local to this device, like the collapsed groups.
 */
const STORAGE_KEY = 'topics-project-folders';

/** Sidebar item id (`project:<path>`) to "is it open". */
export type FolderChoices = Readonly<Record<string, boolean>>;

export function loadFolderChoices(): FolderChoices {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, boolean] => typeof e[1] === 'boolean'));
  } catch {
    return {};
  }
}

export function rememberFolderChoice(id: string, open: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadFolderChoices(), [id]: open }));
  } catch { /* private mode */ }
}

/** Adds the projects the open panes ask for, except folders the person closed. */
export function expandForPanes(expanded: string[], fromPanes: readonly string[], choices: FolderChoices): string[] {
  const added = fromPanes.filter((id) => choices[id] !== false && !expanded.includes(id));
  return added.length > 0 ? [...expanded, ...new Set(added)] : expanded;
}

/** The expanded projects of a fresh page: the remembered folders, then the open panes. */
export function initialExpanded(fromPanes: readonly string[], choices: FolderChoices): string[] {
  return expandForPanes(Object.keys(choices).filter((id) => choices[id]), fromPanes, choices);
}
