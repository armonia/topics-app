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
  /** L'organizzazione che lo vede (migration 092). NULL = solo chi possiede questa macchina. */
  orgId?: string | null;
  /** Chi l'ha messo qui. Serve al solo caso `incognito`, non è un permesso. */
  ownerPersonId?: string | null;
  /** Marcato incognito: fuori dall'elenco dei compagni d'organizzazione. */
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
