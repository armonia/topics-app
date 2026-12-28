### Requirement: WORKTREE-21 — A new worktree shares its blocks with the main checkout

Where the disk clones files (APFS, btrfs, XFS) a new worktree made by Topics or
by the worktree hook SHALL take each tracked file whose bytes equal the starting
commit's blob as a clone of the main checkout's file, and let git write the rest.
An uncommitted change, an untracked file or an ignored file of the main checkout
SHALL NOT reach the worktree. Where the disk does not clone, the worktree SHALL
be born as `git worktree add` makes it. Sparse checkout patterns and the
`post-checkout` hook SHALL apply as with `git worktree add`.

The throwaway checkouts of this repository (a native chat's own checkout, a node
check, a node delivery proof, the reviewer's, the inspection's and the
integration measure's) SHALL be born the same way. A birth stopped by a signal
while the checkout is filled SHALL leave no checkout behind.

#### Scenario: A dirty main checkout

- GIVEN a main checkout with a modified, a staged, a deleted and an untracked file
- WHEN a worktree is born from its `main`
- THEN `git status` in the worktree is empty and every file holds the commit's content

#### Scenario: A disk that does not clone

- GIVEN a repository on a file system without reflinks
- WHEN a worktree is born
- THEN git alone checks it out

#### Scenario: A worktree of Topics on APFS

- GIVEN a checkout of this repository on macOS
- WHEN a worktree is born from it
- THEN, once the command is over, its files and index own less than 20 MB of disk, and at least one file is a clone

#### Scenario: A throwaway checkout on APFS or btrfs

- GIVEN a checkout of this repository on a disk that clones
- WHEN a native chat's checkout or a node check checkout is born from it
- THEN its `git status` is empty, its content is the commit's, and before any package is installed it owns less than 20 MB of disk

#### Scenario: A birth stopped half-way

- GIVEN a birth that is filling its checkout
- WHEN its process group receives SIGTERM
- THEN no folder, registration or new branch of it remains
