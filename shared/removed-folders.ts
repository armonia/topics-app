/**
 * Topics' own Trash (WORKTREE-09) as `GET /api/removed-folders` gives it. The
 * server is `native/server-app/src/wire/worktrees/gate/removed_folders.rs`.
 */

/** What keeps a folder; the server's sentence travels beside it. */
export type RemovedFolderKeptBy = 'card' | 'files' | 'work' | 'clock' | 'off';

export interface RemovedFolder {
  id: string;
  name: string;
  /** Where it was: the full path. Empty for the files of a deleted chat, each from a place of its own. */
  from: string;
  card: string | null;
  /** The title of that card, else the name of its chat; `null` when neither was there. */
  title: string | null;
  /** An evidence folder (screenshots and test files): its `name` is an id, never to be shown. */
  files: boolean;
  /** The files of a deleted chat: no round deletes them. */
  chat: boolean;
  at: string;
  bytes: number;
  /** When it may be deleted for good; `null` while something keeps it. */
  deletedAt: string | null;
  keptBecause: string | null;
  keptBy: RemovedFolderKeptBy | null;
  /** With `keptBy: 'clock'`: how long Topics still has to be on. */
  holdHours: number | null;
}

export interface RemovedFoldersPayload {
  /** The folders go to Topics' own Trash on this system. */
  own: boolean;
  folders: RemovedFolder[];
}

/** `GET /api/removed-folders/{id}/inside`: what a person reads before they delete a folder for good. */
export interface RemovedFolderInside {
  /** At most ten: the repositories first, each as one name ending with `/`, then the heaviest. */
  files: Array<{ path: string; bytes: number }>;
  /** All of them, the ones not named too. */
  count: number;
  /** How many of them are repositories: their commits go with the folder. */
  repositories: number;
  bytes: number;
  /** Git said which files it does not have. False: nobody could, and every file counts. */
  toldByGit: boolean;
}

export interface RestoredFolder {
  ok: true;
  /** Empty for the files of a deleted chat. */
  path: string;
  /** Its project is no longer in its place: git does not know the folder. */
  outOfGit: boolean;
}
