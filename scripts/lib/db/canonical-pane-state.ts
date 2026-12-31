/**
 * A project pane names its folder the way it was opened; the topics name it
 * the way it IS.
 *
 * `server/routes/topics.ts` stores `topic.projectPath` canonical (links
 * resolved, see `canonical-project-path.ts`). The pane `project:<path>` in
 * `pane-store-v2` keeps the RAW path it was born with, and the client matches
 * the two by string (`useProjectChatSync`, `signals.ts`). A window opened
 * from a pane whose path goes through a symlink therefore shows NO chat: every
 * topic of that folder is filed under the resolved path. Browser and file
 * panes never go through that comparison, which is why it looked like a
 * chat-only fault. And the raw pane feeds itself: the sidebar derives a
 * project entry from the persisted pane ids, so every click reopens it raw.
 *
 * The fix lives on the SERVER, on the value it serves and on the row it
 * repairs at boot: the client keeps its own path unchanged.
 *
 * WHY A TOMBSTONE AND NOT JUST THE RENAME. The client hydrate is a UNION of the
 * local snapshot (localStorage) and the server one. Serving the canonical pane
 * while a device still holds the raw one in localStorage would show TWO tabs
 * of the same project. Absence is not a close (that is the rule of
 * `services/pane-retirement-cascade.ts`); a tombstone on the raw id is. It
 * takes the seq of the row that serves it (`pane-close-marks.ts`), which beats
 * every raw pane opened until then, so the raw copy dies on every device. A
 * `project:` pane holds no topic and no terminal session, so the retirement
 * cascade that tombstone triggers archives nothing (proven in the test file
 * next to this one).
 *
 * PURE: the canonicalisation arrives as a parameter, so the tests never touch
 * the filesystem and the boot repair and the read path share one decision.
 */

const PROJECT_PANE_PREFIX = "project:";

export function projectPaneId(projectPath: string): string {
  return PROJECT_PANE_PREFIX + encodeURIComponent(projectPath);
}

/** The path a `project:` pane id encodes, or null for any other id (or a corrupt encoding). */
export function projectPathOfPaneId(id: string): string | null {
  if (!id.startsWith(PROJECT_PANE_PREFIX)) return null;
  try {
    return decodeURIComponent(id.slice(PROJECT_PANE_PREFIX.length));
  } catch {
    return null;
  }
}

