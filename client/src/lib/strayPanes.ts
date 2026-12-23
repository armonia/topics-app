/** How a project's own tab is told apart while a window holds it (WINDOW-06).
 *  Alone here: the sidebar asks it at every start, the rest of `projectPanes.ts`
 *  is for whoever moves a tab. */
export const STRAY_KEY = 'project-tab:';

export const isBranded = (pane: { stableKey?: string; projectPath?: string } | null | undefined) =>
  !!pane?.projectPath && !!pane.stableKey?.startsWith(STRAY_KEY);

/** A tab of a project that is, for now, a tab of a window. A chat finds its
 *  project through its topic, and is not one of these. */
export function isStrayProjectPane<T extends { type: string; projectPath?: string; stableKey?: string }>(pane: T | null | undefined): pane is T & { projectPath: string } {
  return isBranded(pane) && pane!.type !== 'chat' && pane!.type !== 'project';
}
