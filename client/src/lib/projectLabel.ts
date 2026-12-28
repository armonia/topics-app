import { basename } from './path-utils';

/**
 * Friendly display label for a workspace project path: the basename, with
 * the full path as a fallback if basename can't extract one (e.g. relative
 * or single-segment paths).
 *
 * Every surface that shows a project name (sidebar, command palette, master
 * strip, chat tab project chip, the bell) reads from here. Don't reimplement
 * the `.split('/').pop()` dance at a call site.
 *
 * A server on Windows sends its paths with backslashes (a terminal's cwd,
 * seen in the bell on 05/11 as the whole `C:\Users\...` path): they count as
 * separators here too, so the label is the folder's name there as well.
 *
 * Its own module on purpose: the bell's ledger is computed at boot, and
 * importing this from `buildSidebarItems` pulled the whole sidebar builder
 * into the first download (about 14 KB, measured on 22/11).
 */
export function getProjectLabel(projectPath: string): string {
  return names().get(keyOf(projectPath)) ?? (basename(projectPath.replace(/\\/g, '/')) || projectPath);
}

/*
 * THE NAME THE PERSON GAVE wins over the directory's, everywhere. The board
 * index feeds it (`boardProjectsStore`); the last answer is kept on the device,
 * so a project renamed for discretion does not show its old name while the
 * index is on its way.
 */
const NAMES_KEY = 'topics-project-names';
let named: Map<string, string> | null = null;
let version = 0;

const keyOf = (path: string): string => path.replace(/[\\/]+$/, '');

function names(): Map<string, string> {
  if (named) return named;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(NAMES_KEY) ?? '[]');
    named = new Map(Array.isArray(parsed) ? (parsed as [string, string][]) : []);
  } catch {
    named = new Map();
  }
  return named;
}

/** Replaces the known names with those of `projects`. True when something changed. */
export function setProjectNames(projects: readonly { path: string; name: string }[]): boolean {
  const next = new Map(projects.filter((p) => p.path && p.name).map((p) => [keyOf(p.path), p.name] as const));
  const held = names();
  if (held.size === next.size && [...next].every(([path, name]) => held.get(path) === name)) return false;
  named = next;
  version++;
  try {
    localStorage.setItem(NAMES_KEY, JSON.stringify([...next]));
  } catch { /* private mode: the names come with the index again */ }
  return true;
}

/** Moves whenever a name does: what a memo of labels depends on. */
export const projectNamesVersion = (): number => version;
