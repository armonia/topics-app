/**
 * A working folder (git worktree) is never a project. This module is the ONE
 * answer to "which project does this folder belong to", for every source of a
 * path: chats, open panes, pins, terminals, files, browsers.
 *
 * Pure on purpose: what it knows comes in as a `ProjectRootContext`. The live
 * one is held by `state/projectRoots.ts`.
 */

import { standsAlone, type MergeMode } from '../../../shared/project-family';

export interface ProjectRootContext {
  /** Worktree folder -> project folder: the server's git answer, the worktrees table, the last ones seen. */
  roots: Readonly<Record<string, string>>;
  /** Repository folder name (project slug or directory name) -> project folder. Unambiguous names only. */
  repos?: Readonly<Record<string, string>>;
  /** Directories that hold worktrees laid out as `<dir>/<repo>/<name>`. */
  treeRoots?: readonly string[];
  /** Registered projects nobody merged into another: they keep their row even when the folder is a worktree. */
  own?: readonly string[];
}

export const NO_PROJECT_ROOTS: ProjectRootContext = { roots: {} };

/** Claude Code keeps its worktrees inside the checkout: the path alone names the repository. */
const CLAUDE_WORKTREE = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/;
/** `<dir>/<repo>/<name>` */
const TREE_ENTRY = /^(.+)[\\/]([^\\/]+)[\\/][^\\/]+$/;
/** Topics' default worktree root, known even when no row is left under it. */
const DEFAULT_TREE_ROOT = /[\\/]\.topics[\\/]worktrees$/;

/**
 * The project folder of `path`; `path` itself when it is not a worktree. Works
 * for a folder that is gone: nothing here reads the disk.
 */
export function resolveProjectRoot(path: string, ctx: ProjectRootContext): string {
  if (ctx.own?.includes(path)) return path;
  const known = ctx.roots[path];
  if (known) return known;
  const claude = CLAUDE_WORKTREE.exec(path);
  if (claude) return ctx.roots[claude[1]] ?? claude[1];
  const entry = TREE_ENTRY.exec(path);
  if (entry && (DEFAULT_TREE_ROOT.test(entry[1]) || ctx.treeRoots?.includes(entry[1]))) {
    return ctx.repos?.[entry[2]] ?? path;
  }
  return path;
}

/**
 * `resolveProjectRoot` for a folder that may sit INSIDE a worktree (a terminal's
 * cwd): the worktree part is swapped for its project, the rest is kept.
 */
export function resolveProjectFolder(path: string, ctx: ProjectRootContext): string {
  let head = path;
  while (head) {
    if (ctx.own?.includes(head)) return path;
    const root = resolveProjectRoot(head, ctx);
    if (root !== head) return root + path.slice(head.length);
    const cut = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'));
    head = cut > 0 ? head.slice(0, cut) : '';
  }
  return path;
}

/** The name drawn on a row that lives in a worktree of its project, or undefined. */
export function worktreeFolderName(path: string | undefined, ctx: ProjectRootContext): string | undefined {
  if (!path) return undefined;
  let head = path;
  while (head) {
    if (ctx.own?.includes(head)) return undefined;
    if (resolveProjectRoot(head, ctx) !== head) return head.split(/[\\/]/).filter(Boolean).pop();
    const cut = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'));
    head = cut > 0 ? head.slice(0, cut) : '';
  }
  return undefined;
}

export interface ProjectRootSources {
  /** `worktreeRoots` of GET /api/topics. */
  serverRoots?: Readonly<Record<string, string>>;
  /** Rows of the worktrees table. */
  worktrees?: ReadonlyArray<{ absPath: string; projectId: string }>;
  /** Registered projects. */
  projects?: ReadonlyArray<{ id: string; path: string; slug?: string; parentId?: string | null; mergeMode?: MergeMode; archived?: boolean }>;
  workspaceProjects?: readonly string[];
  /** Roots seen in an earlier session: what still places a folder deleted since. */
  remembered?: Readonly<Record<string, string>>;
}

/** Folds every source into one context. Later sources win: remembered < server (git) < table. */
export function buildProjectRootContext(src: ProjectRootSources): ProjectRootContext {
  const projects = src.projects ?? [];
  const pathById = new Map(projects.map((p) => [p.id, p.path]));
  const registered = new Set(projects.map((p) => p.path));

  const roots: Record<string, string> = {};
  // A folder registered as a project today is no longer the worktree it may once have been.
  for (const [folder, root] of Object.entries(src.remembered ?? {})) if (!registered.has(folder)) roots[folder] = root;
  Object.assign(roots, src.serverRoots);
  const treeRoots = new Set<string>();
  const slugById = new Map(projects.map((p) => [p.id, p.slug]));
  for (const wt of src.worktrees ?? []) {
    const root = pathById.get(wt.projectId);
    if (!root || root === wt.absPath) continue;
    roots[wt.absPath] = root;
    const entry = TREE_ENTRY.exec(wt.absPath);
    if (entry && entry[2] === slugById.get(wt.projectId)) treeRoots.add(entry[1]);
  }
  const own = projects.filter(standsAlone).map((p) => p.path);
  for (const folder of own) delete roots[folder];
  // A project that is itself a worktree (registered as one) is one hop from the real one.
  for (const [folder, root] of Object.entries(roots)) {
    const next = roots[root];
    if (next && next !== folder) roots[folder] = next;
  }

  const repos = new Map<string, string | null>();
  const name = (key: string | undefined, path: string) => {
    if (!key || roots[path]) return;
    const prev = repos.get(key);
    repos.set(key, prev === undefined || prev === path ? path : null);
  };
  for (const p of projects) name(p.slug, p.path);
  for (const path of [...projects.map((p) => p.path), ...(src.workspaceProjects ?? []), ...Object.values(roots)]) {
    name(path.split(/[\\/]/).filter(Boolean).pop(), path);
  }

  return {
    roots,
    repos: Object.fromEntries([...repos].filter((e): e is [string, string] => e[1] !== null)),
    treeRoots: [...treeRoots],
    own,
  };
}
