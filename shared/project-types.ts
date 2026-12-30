// The row of a project as the server sends it. `types.ts` gives it out again, with the messages that carry it.
import type { PermissionPolicy } from './types';

/** `github`: the board pushes the branch and opens the PR. `publish-script`: the project's own script publishes from local main. `none`: nothing to publish. */
export type PublishMode = 'github' | 'publish-script' | 'none';

/** First-class Project entity (Phase A · migration 016). */
export interface Project {
  id: string;
  name: string;
  /** Lowercase, hyphenated identifier — UNIQUE. Used in `~/.topics/worktrees/<slug>/`. */
  slug: string;
  /** Absolute filesystem path to the project's primary working directory. */
  path: string;
  color?: string | null;
  icon?: string | null;
  archived: boolean;
  /** The organisation that sees it (migration 092). NULL = only who owns this machine. */
  orgId?: string | null;
  /** Who put it here. Only the `incognito` case reads it: it is not a permission. */
  ownerPersonId?: string | null;
  /** Marked incognito: left out of what the others of the organisation see listed. */
  incognito?: boolean;
  /** Created on purpose: it has a sidebar row before anyone opens it (PROJECT-LISTED-01). */
  listed?: boolean;
  /** `projects.id` of the parent project (one level deep), null for a top-level project. */
  parentId?: string | null;
  /** On a child: `accorpa` shares the parent's board and sidebar entry, `separa` keeps its own. */
  mergeMode?: 'accorpa' | 'separa';
  /** How the delivered branch is published; absent = `github`. */
  publishMode?: PublishMode;
  /** The channel bridge chats under this project, in the order they were linked; empty = none. */
  channelChats?: string[];
  /** The project's default permission policy; null/absent = follows the app-wide default. */
  permissionPolicy?: PermissionPolicy | null;
  /** Plain-words rules the permission reviewer reads ("ask me before every deploy"). */
  permissionRules?: string | null;
  createdAt: string;
  updatedAt: string;
}
