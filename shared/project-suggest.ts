/**
 * Which project a scheduled job or a channel belongs to, when its own name or
 * folder says so. It only ever proposes: a person confirms every link, so a
 * doubt (two projects named with the same weight) answers with nothing.
 */

export interface SuggestProject { id: string; name: string; path: string }
export interface SuggestSubject {
  name: string;
  /** Absolute folders and files the subject works on; empty for a channel. */
  paths: string[];
}
export type SuggestReason = 'name' | 'folder';
export interface ProjectSuggestion { projectId: string; reason: SuggestReason }

/** Lowercase words without accents or marks: «#⏳-River-Forum» gives [river, forum]. */
export function nameWords(text: string): string[] {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function positionOf(words: string[], wanted: string[]): number {
  if (wanted.length === 0) return -1;
  for (let i = 0; i + wanted.length <= words.length; i++) if (wanted.every((word, k) => words[i + k] === word)) return i;
  return -1;
}

const trimSlash = (path: string) => path.replace(/[\\/]+$/, '');
const folderOf = (path: string) => trimSlash(path).split(/[\\/]/).pop() ?? '';

/**
 * `whoNames` are the agents and the people of this installation: «#notes-with-ada»
 * says who answers there, not that it belongs to a project called «Ada».
 */
export function suggestProject(subject: SuggestSubject, projects: SuggestProject[], whoNames: string[] = []): ProjectSuggestion | null {
  const who = new Set(whoNames.map((name) => nameWords(name).join(' ')));
  const words = nameWords(subject.name);
  const named = projects.flatMap((project) => {
    const best = [project.name, folderOf(project.path)]
      .map((label) => nameWords(label))
      .filter((label) => label.join('').length >= 3 && !who.has(label.join(' ')))
      .map((label) => ({ size: label.length, at: positionOf(words, label) }))
      .filter((hit) => hit.at >= 0)
      .sort((a, b) => b.size - a.size || a.at - b.at)[0];
    return best ? [{ id: project.id, ...best }] : [];
  });
  if (named.length > 0) {
    const size = Math.max(...named.map((hit) => hit.size));
    const longest = named.filter((hit) => hit.size === size);
    // «Harbor: figures for Meadow» opens with its own project; two names further in are a doubt.
    const own = longest.length === 1 ? longest : longest.filter((hit) => hit.at === 0);
    return own.length === 1 ? { projectId: own[0]!.id, reason: 'name' } : null;
  }
  const inside = (path: string) => projects
    .filter((project) => path === trimSlash(project.path) || path.startsWith(`${trimSlash(project.path)}/`) || path.startsWith(`${trimSlash(project.path)}\\`))
    .sort((a, b) => b.path.length - a.path.length)[0]?.id;
  const homes = new Set(subject.paths.map(trimSlash).map(inside).filter((id): id is string => !!id));
  return homes.size === 1 ? { projectId: [...homes][0]!, reason: 'folder' } : null;
}

/** The absolute paths a command names, in its words and inside a `sh -c` line. */
export function commandPaths(argv: string[], cwd: string | null | undefined): string[] {
  const found = argv.flatMap((word) => word.match(/(?<![\w.~-])(?:[A-Za-z]:\\|\/)[^\s"'`;|&<>()$]+/g) ?? []);
  return [...(cwd && trimSlash(cwd) ? [cwd] : []), ...found];
}
