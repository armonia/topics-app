# Worktrees

First-class worktree entities backing topic-bound checkouts.

## Why a sweep exists

A worktree is a full checkout, and on this repository that is roughly 600 MB
each: measured on 2026-08-25, `~/.topics/worktrees` held **5.4 GB across nine
directories**, while the same repository carried **202 `topics/*` branches**
against **66 registered worktrees**. Branches outlive their checkouts about
three to one, which is the shape the sweep is built around — a branch is 41
bytes and a checkout is not.

The sweep is therefore not tidiness. Without it a machine that dispatches agents
fills its disk in weeks, and the requirements below describe what it is allowed
to throw away and — the harder half — what it must refuse to touch. Every rule
that RESERVES something is there because deleting it once cost real work:
uncommitted changes in a worktree the agent had not finished with, a branch that
looked landed by ancestry and was not, a checkout another session was standing
in. The one-way door is the reason the sweep asks `branch-status` (LAND-01) what
"merged" means instead of deciding for itself.

### Requirement: WORKTREE-01 — Worktree Entity Lifecycle

The system SHALL persist a first-class `Worktree` entity representing a checked-out git working copy of a project at a specific branch, supporting create (with three modes), read, rename (display name only in this phase), and delete operations. Each worktree SHALL be uniquely identified by a UUID and SHALL hold a unique `(project_id, name)` pair plus a unique absolute filesystem path.

#### Scenario: Create a worktree on a fresh branch from base ref
- **GIVEN** a project exists at `/Users/x/code/foo`
- **WHEN** the user creates a worktree with `mode: 'branch'`, `base_ref: 'main'`, and an auto-generated name
- **THEN** the system SHALL persist a new `worktrees` row with `status: 'pending'` and broadcast `worktree:new`
- **AND** the system SHALL run `git worktree add -b <branch_name> <abs_path> main` against `/Users/x/code/foo`
- **AND** upon successful checkout, SHALL update the row to `status: 'ready'` and broadcast `worktree:updated`
- **AND** the directory `~/.topics/worktrees/<project-slug>/<worktree-name>/` SHALL exist with the new branch checked out

#### Scenario: Create a worktree by reusing an existing branch
- **GIVEN** a project has an existing branch `feature/auth`
- **WHEN** the user creates a worktree with `mode: 'reuse'` and that branch name
- **THEN** the system SHALL run `git worktree add <abs_path> feature/auth`
- **AND** SHALL persist the row referencing that branch as the working branch
- **AND** SHALL NOT create a new branch

#### Scenario: Create a detached worktree at a specific ref
- **GIVEN** a project exists
- **WHEN** the user creates a worktree with `mode: 'detached'` and a ref (commit sha or tag)
- **THEN** the system SHALL run `git worktree add --detach <abs_path> <ref>`
- **AND** the row's `branch_name` SHALL be NULL
- **AND** the row's `mode` SHALL be `'detached'`

#### Scenario: Worktree creation fails when source repo is itself a worktree
- **GIVEN** the project's `path` is itself a git worktree (the resolved `.git` is a file, not a directory)
- **WHEN** the user attempts to create a worktree
- **THEN** the system SHALL reject the request with HTTP 400 and a clear error message
- **AND** SHALL NOT persist any row
- **AND** the error SHALL guide the user to pick the original repo instead

#### Scenario: Worktree creation surfaces git errors with status `error`
- **GIVEN** a worktree-creation `git worktree add` exits with a non-zero status
- **WHEN** the manager catches the failure
- **THEN** the row SHALL transition to `status: 'error'` with the captured stderr stored
- **AND** SHALL broadcast `worktree:updated` with the error payload
- **AND** the row SHALL NOT be auto-deleted (the user can retry or manually clean up)

#### Scenario: Concurrent worktree creations on the same project are serialised
- **GIVEN** the user issues two worktree-create requests against the same project within the same second
- **WHEN** both requests are processed
- **THEN** the system SHALL serialise them via an in-memory queue keyed by `project_id`
- **AND** the first SHALL complete before the second starts
- **AND** both SHALL eventually result in distinct worktree rows with `status: 'ready'`

#### Scenario: Concurrent worktree creations on different projects run in parallel
- **GIVEN** the user issues worktree-create requests against two different projects simultaneously
- **WHEN** both requests are processed
- **THEN** the system SHALL run them in parallel (the queue is per-project)
- **AND** total wall-clock SHALL approach max(t1, t2), not t1 + t2

### Requirement: WORKTREE-02 — Adjective-Noun Naming Generator

The system SHALL provide an automatic worktree-name generator that produces distinctive, filesystem-safe `<adjective>-<noun>` strings drawn from embedded vocabularies of approximately 500 adjectives and 500 nouns. Collision rate against existing worktree names SHALL be < 0.5% on a freshly-seeded project.

#### Scenario: Generator produces a unique name on first try
- **WHEN** the generator is invoked for a project with no existing worktrees
- **THEN** it SHALL produce a string matching `^[a-z]+-[a-z]+$`
- **AND** the string SHALL be safe for use as a directory name on macOS / Linux / Windows

#### Scenario: Generator suffixes on collision
- **GIVEN** a project already has a worktree named `lyrical-cobra`
- **WHEN** the generator returns `lyrical-cobra` again on a retry
- **THEN** after 5 collisions the generator SHALL append a 4-char hex suffix → `lyrical-cobra-3a7f`
- **AND** the resulting string SHALL still match `^[a-z]+-[a-z]+(-[0-9a-f]{4})?$`

#### Scenario: Generator skips a name whose branch already exists
- **GIVEN** a card of the board, open or finished, once named the branch `topics/lyrical-cobra`, or the repository has that branch locally or as `origin/topics/lyrical-cobra`
- **WHEN** the generator draws `lyrical-cobra`
- **THEN** it SHALL count it as a collision and draw again

#### Scenario: User can override the generated name at create time
- **GIVEN** the generator suggests `mural-polio`
- **WHEN** the user edits the name field to `feature-auth-redesign`
- **THEN** the system SHALL accept any string matching `^[a-z][a-z0-9-]{0,63}$`
- **AND** SHALL reject names with control chars, whitespace, or characters outside that regex

### Requirement: WORKTREE-03 — Worktree Deletion Cascade

When a worktree is deleted, the system SHALL clean up the on-disk directory, optionally delete the branch (if `mode = 'branch'` and the branch has no other worktrees), null out `topics.worktree_id` for any topic bound to that worktree (via FK `ON DELETE SET NULL`), and purge persisted ui_state references using the existing `purgeTopicFromUiState` machinery. The originating project SHALL be unaffected.

#### Scenario: Delete a `branch`-mode worktree removes the directory and branch
- **GIVEN** a worktree in `mode: 'branch'` exists with `branch_name: 'topics/lyrical-cobra'`
- **WHEN** the user issues `DELETE /api/worktrees/:id`
- **THEN** the system SHALL run `git worktree remove <abs_path>`
- **AND** SHALL run `git branch -D topics/lyrical-cobra` against the project's repo
- **AND** SHALL DELETE the row from the worktrees table
- **AND** any bound topics' `worktree_id` SHALL transition to NULL via FK
- **AND** SHALL broadcast `worktree:deleted`

#### Scenario: Delete a `reuse`-mode worktree preserves the branch
- **GIVEN** a worktree in `mode: 'reuse'` exists referencing branch `feature/auth`
- **WHEN** the user issues `DELETE /api/worktrees/:id`
- **THEN** the system SHALL run `git worktree remove <abs_path>`
- **AND** SHALL NOT run `git branch -D` (the branch may be referenced elsewhere)
- **AND** SHALL DELETE the row

#### Scenario: Bound topics fall back to project path after worktree deletion
- **GIVEN** a topic has `worktree_id` referencing worktree X with `abs_path = ~/.topics/worktrees/foo/lyrical-cobra/`
- **WHEN** worktree X is deleted
- **THEN** the topic's `worktree_id` SHALL be set to NULL via the FK cascade
- **AND** the topic SHALL continue to function with all chat, tool, and slash commands operating against `topic.project_path`
- **AND** the topic settings panel SHALL no longer show the Worktree section

#### Scenario: ui_state references to deleted worktree are purged atomically
- **GIVEN** a worktree is referenced inside a `pane-store-v2` snapshot in `ui_state`
- **WHEN** the worktree is deleted
- **THEN** the system SHALL extend the existing `purgeTopicFromUiState` transaction (`BEGIN IMMEDIATE` + `MAX(server_seq)+1`) to also strip references to the deleted worktree id
- **AND** SHALL broadcast a `ui-state:patch` event with the bumped `server_seq`
- **AND** the `payload_version=2` invariant SHALL be preserved

### Requirement: WORKTREE-04 — Worktree Rename (Display Name Only in This Phase)

The system SHALL allow renaming a worktree's display `name` (the string shown in the UI) without changing the underlying git branch name or the on-disk directory path. Git-branch rename is deferred to a later phase. The slug-derived directory path is determined at creation time and is immutable.

#### Scenario: Rename only updates display name
- **GIVEN** a worktree exists with `name: 'lyrical-cobra'` and `branch_name: 'topics/lyrical-cobra'`
- **WHEN** the user issues `PATCH /api/worktrees/:id` with `{ name: 'auth-redesign' }`
- **THEN** the system SHALL update only the `name` column to `'auth-redesign'`
- **AND** the `branch_name` column SHALL remain `'topics/lyrical-cobra'`
- **AND** the on-disk directory SHALL remain at the original `abs_path`
- **AND** SHALL broadcast `worktree:updated` with the new name

#### Scenario: Rename validates uniqueness within the project
- **GIVEN** project P has worktrees `lyrical-cobra` and `mural-polio`
- **WHEN** the user attempts to rename `mural-polio` → `lyrical-cobra`
- **THEN** the system SHALL reject the request with HTTP 409
- **AND** the conflict response SHALL name the existing worktree

### Requirement: WORKTREE-05 — Worktree-Aware Git Watcher

The git-watcher SHALL be extended to watch each worktree's absolute path independently of the project's primary path. When a watched path is a worktree, broadcasts SHALL include a `worktreeId` field. Existing watcher subscriptions on project paths without worktrees SHALL behave exactly as today.

#### Scenario: Watcher emits worktree-scoped status events
- **GIVEN** a worktree exists at `~/.topics/worktrees/foo/lyrical-cobra/`
- **WHEN** the user makes a file change inside that directory
- **THEN** within 500 ms (the existing debounce window) the watcher SHALL broadcast `git:status`
- **AND** the broadcast envelope SHALL include `worktreeId: <id>` alongside the existing `projectPath` field
- **AND** the broadcast SHALL contain the worktree's branch, ahead/behind, and porcelain status

#### Scenario: Project-path watcher is unchanged for non-worktree paths
- **GIVEN** a topic with `project_path = '/Users/x/code/foo'` and no worktree binding
- **WHEN** files change inside `/Users/x/code/foo`
- **THEN** the watcher SHALL emit `git:status` with no `worktreeId` field
- **AND** consumers that did not opt in to worktree awareness SHALL continue to handle the broadcast exactly as today

### Requirement: WORKTREE-06 — One root, and the environment decides it

The system SHALL resolve the directory that holds dispatch worktrees from the
environment, in this order: an explicit `TOPICS_WORKTREES_DIR`, otherwise
`<TOPICS_HOME>/worktrees`, otherwise `<home>/.topics/worktrees`. The resolution
SHALL be a pure calculation over strings and SHALL NOT touch the disk.

`TOPICS_WORKTREES_DIR` SHALL win outright: it is an override, not a subdirectory
of `TOPICS_HOME`.

The root SHALL NOT be computed anywhere else. A hard-coded
`<home>/.topics/worktrees` ignores `TOPICS_HOME`, and a worktree created outside
the root that every sweep scans is a worktree no sweep can ever find: measured
2026-08-19, fifty-five orphan directories (`e2e-naming-…`, `e2e-rename-…`,
`e2e-archive-…`) were invisible to every reaper for exactly that reason.

#### Scenario: `TOPICS_HOME` is set
- **GIVEN** `TOPICS_HOME` points at a directory
- **THEN** the worktree root SHALL be that directory plus `/worktrees`

#### Scenario: nothing is set
- **GIVEN** neither variable is set
- **THEN** the root SHALL be `<home>/.topics/worktrees`

#### Scenario: the explicit override
- **GIVEN** `TOPICS_WORKTREES_DIR` is set alongside a different `TOPICS_HOME`
- **THEN** the root SHALL be the override, and SHALL NOT be nested under `TOPICS_HOME`

### Requirement: WORKTREE-07 — Slimming deletes build output, and refuses anything git knows about

The system SHALL be able to reclaim the space a worktree spends on regenerable
directories by DELETING them — not by symlinking a shared copy. A shared
`node_modules` behind a symlink looks free and is not: a branch that changes
`client/package.json` would silently use another branch's dependencies, and an
install inside the worktree would write into the real ones.

The candidates SHALL come from a CLOSED list of names, and a name that is
generic SHALL stay off it. `node_modules`, the framework caches (`.next`,
`.nuxt`, `.svelte-kit`, `.turbo`, `.parcel-cache`, `.vite`, `.astro`), the
Python caches, and the QA output directories (`test-results`,
`playwright-report`) are on it. `dist`, `build`, `out` and `coverage` are NOT:
they are seventeen megabytes in total and their names mean different things in
different projects, which is the wrong trade for a deletion.

A directory whose name is ambiguous across ecosystems SHALL require a MARKER
inside it to qualify — `target` counts only when it carries `CACHEDIR.TAG`.

Before deleting anything, the system SHALL pass TWO gates, and a candidate that
fails either SHALL be REFUSED with the reason: git must declare the path
ignored, and git must find no tracked file underneath it. The tracked-file
question SHALL be asked first — a directory somebody force-added into the index
is somebody's decision, and it outranks the ignore rules.

Symlinks SHALL never be followed and never removed. The search SHALL NOT descend
into `.git`, SHALL stop at a bounded depth, and SHALL NOT descend into a
directory it has already matched.

An operator SHALL be able to exempt names through `TOPICS_WORKTREE_SLIM_SKIP`. The server itself SHALL always
exempt the QA output directories, at the delivery of a card, under the cap of a project and in the idle sweep:
the pictures a review looks at are in there. They SHALL stay while the card is open and SHALL NOT keep its folder
once it is closed: they go to the Trash with it, whole.

#### Scenario: the ordinary case
- **GIVEN** a worktree carrying `node_modules`, ignored by git and holding no tracked file
- **THEN** it SHALL be deleted, and the freed bytes SHALL be reported

#### Scenario: the pictures of a delivered card
- **GIVEN** a card in review whose worktree carries `node_modules` and a `test-results` with a picture, both ignored
- **WHEN** its delivery slims the worktree, and later the card is closed and a round takes the folder away
- **THEN** `node_modules` SHALL go at the delivery and the picture SHALL stay; then the folder SHALL go to the Trash with the picture in it

> Tests: `native/server-app/src/wire/dispatcher/host_ports/tests.rs`, `a_delivered_worktree_is_slimmed`; `native/server-worktrees/tests/saved.rs`, `a_finished_folder_goes_to_the_trash_with_what_its_tests_showed`.

#### Scenario: a tracked file inside an artefact directory
- **GIVEN** a directory on the list that nevertheless contains a tracked file
- **THEN** it SHALL be REFUSED with «contiene file tracciati», and SHALL survive

#### Scenario: ignored but not on the list
- **GIVEN** an ignored directory whose name is not on the closed list
- **THEN** it SHALL survive: being ignored is not enough to be regenerable

#### Scenario: the working tree is unchanged
- **GIVEN** a worktree before and after slimming
- **THEN** `git status --porcelain` SHALL be identical
- **AND** running the sweep a second time SHALL find nothing left to do

#### Scenario: the root is gone
- **GIVEN** a root directory that does not exist
- **THEN** the result SHALL be empty, and SHALL NOT be an error

### Requirement: WORKTREE-08 — A new worktree is born from `main`, never from `HEAD`

The system SHALL create a dispatch worktree from the integration branch, checked
by its full ref (`refs/heads/<main>`) so a file of the same name, or a remote of
the same name, cannot answer the question. A remote-only `origin/main` SHALL NOT
qualify.

When that branch cannot be verified — it does not exist, the project has no repo
path, or git does not answer — the system SHALL fall back to `HEAD` and SHALL
SAY SO, carrying both the flag and the reason. The fallback is a degraded mode
and must be legible as one.

Without a repo path the system SHALL fall back WITHOUT calling git at all.

> Written from the incident, not from the hypothesis. With `HEAD` as the base,
> one night (2026-08-11) produced: task branches inheriting 147 commits from
> other sessions, deliveries resting on commits that had never landed, two
> migration-number collisions (a tree stuck at 088 against a main at 089), an
> embedded manifest regenerated without somebody else's migration, and an agent
> that "fixed" tests on main while chasing a message that existed only on an
> unlanded branch — main red for an hour.

#### Scenario: the integration branch exists
- **GIVEN** a repository whose shared checkout is standing on some other branch
- **THEN** the new worktree SHALL still be based on `main`, with no fallback flag

#### Scenario: no such branch
- **GIVEN** a repository without a local `main`
- **THEN** the base SHALL be `HEAD`, the fallback flag SHALL be set, and the
  reason SHALL name the missing branch

#### Scenario: no repository path
- **GIVEN** a project with no repo path
- **THEN** the fallback SHALL be immediate, and git SHALL NOT be invoked

### Requirement: WORKTREE-09 — The sweep decides, and every doubt keeps

A periodic sweep SHALL consider every `ready` worktree and choose ONE of six
actions: `reap`, `archive-then-free`, `free-checkout`, `commit-residue`,
`abandon`, `keep`. Overlapping passes SHALL share the one in flight — two
sweeps writing at once fight over `index.lock`, and on 2026-08-19 that cost
seven worktrees.

A worktree whose task is NOT in a terminal state SHALL be kept. Terminal means:
the task is gone, `done`, or archived. A task with a LIVE turn SHALL be kept
whatever else is true, and that question SHALL be asked first.

Uncommitted work SHALL outrank every reason to delete, `done` included. Agent
junk (`.topics-daemon/`, generated summaries) SHALL NOT count as work. A git
probe that FAILS to answer SHALL count as dirty and never as clean: before this
rule a hiccup on `index.lock` unblocked the reap instead of stopping it.

A branch already merged into `main` — by the content rule of LAND-01, not by
ancestry — SHALL be reaped. A branch not merged SHALL NOT be reaped: depending
on what else is true its tip is pinned under `refs/topics/archive/<task>` and
then its checkout is freed, or it is left to a human. The sweep SHALL NEVER
merge a branch into `main`: a card closed without a land may have been closed
that way on purpose, and archiving SHALL happen whatever the board's auto-merge
setting says, because archiving is not landing. Detached and reused checkouts
SHALL always be left to a human.

Before destroying a branch, the sweep SHALL RE-READ the repository instead of
trusting a reported outcome: neither the card's recorded landing state nor what a
land (the manual one, which shares this guard) said it did. On 2026-07-19 a task
lost 139 lines because the outcome was believed.

Before ANY removal of a folder (reap, freed checkout, abandonment, unbinding, the cap,
a folder of another tool), card or no card, the sweep SHALL ask for ignored files only
that folder has (`own-ignored-file.ts`), because git deletes them without a word. One of
them SHALL keep the folder with the file named in the plan. A file identical to the main
checkout's, or output that a command rebuilds, SHALL NOT count. A read that fails SHALL
keep. A folder whose registration git lost SHALL be read through the main checkout.
A tracked file hidden from git (`skip-worktree`, `assume-unchanged`) and present on
disk SHALL keep the folder too.

The same passes, the quarantine and its purge included, SHALL keep a folder that
somebody holds (`worktree-gc-holders.ts`), and the plan SHALL say who:
- ANY process of the machine whose working directory is the folder or below it, compared
  by real path, whoever started it;
- a chat that is not archived, bound to the row or working inside the folder;
- a list of processes (or of chats) that failed, timed out or is partial. Windows
  cannot give that list: there each folder about to go SHALL be asked instead, by
  renaming it and back, which Windows refuses while a process works inside or holds
  a file of it open. A refusal SHALL keep the folder.
The processes SHALL be read once per pass, off the event loop, and read again only for a
folder about to go: before anything is archived, parked or committed for it, and inside
the manager's queue right before the removal. Without root the system hides where the
processes of OTHER users work: those are not seen, and do not make the list partial.
On Linux it also refuses, for the whole session, the user's own `systemd` manager, which
holds a privilege the server lacks: that one process does not make the list partial. Any
other process of the same user does, when it is still refused after three looks a pause
apart; a pid taken by a new process starts its looks over.

The machine setting `worktree_gc_mode` says what the timed cleanup does. `list` works out
the plan, logs it and removes nothing. `saved`, the default when nobody chose, removes only a
folder saved in full. `remove` acts on the whole plan. It covers
the sweep, the per-project cap, the quarantine, the native chats' checkouts and those of
ended sessions, the by-hand pass, and both passes of the nightly
`scripts/worktree-orphans.ts --apply`, which reads it from the database. A value nobody
knows, or a database that cannot be read, SHALL read as `list`. A change that lets the
cleanup remove more than the mode IN FORCE (setting, else environment, else default) SHALL
need the person's signature, here or on a node through the worktree policy: `remove` from
anything else, and clearing a `list`, which falls back to `saved`. Toward `list` is free.

In `saved` every road SHALL ask one rule (`worktree-gc-saved.ts`, through `cleanup-gate.ts`),
before anything is written or stopped for the folder and again right before it goes. The
folder SHALL stay when any of these holds, or when a read fails: a changed or untracked file,
tool leftovers included; ANY ignored file but `node_modules`, judged by presence and never by
a name that looks regenerable, unless every file at that ignored path has the exact whole path of a
known script output or is byte-identical to the main checkout's (a precious name, a link, an
unreadable folder or a passed ceiling keeps it); a symbolic link of the main checkout that points into it; a submodule, or a repository cloned
inside and committed, of which the branch has only a pointer; a commit of its HEAD or of
its branch that no remote holds NOW (asked to the remote, not to `refs/remotes`; held means
reachable from a branch of it or from a `refs/pull/<n>/head` it exposes), a commit on
a local branch included (but where the project never publishes, `publish_mode = none`, what its
local `main` holds counts as saved: its remote stands still); a process that works inside, or has a file of it open from anywhere, a running agent or one that can still be resumed,
an open chat; a card that is not closed; somebody else's lock; no registration in git. In
`saved` the branch SHALL always stay, a kept folder SHALL NOT be slimmed, folders without
`.git` SHALL NOT be quarantined or purged, and git's registrations SHALL NOT be pruned.

A directory git cannot open SHALL count as a read that failed, in every mode: `git status` skips
it, names it on stderr only and still exits 0.

The files SHALL be read again last of all, after the processes and right before the folder
goes. No automatic removal SHALL pass `--force` to git, nor delete by hand a folder git
refused for modified or untracked files; only a person's explicit discard does.

The folder SHALL go to the system's Trash, whole, on every timed road; one the Trash refuses
SHALL stay. Topics SHALL never empty the Trash, and the report SHALL count that space apart,
never as freed. Where nobody sits at a desktop to empty one (Windows, whose Trash Topics cannot fill, and a
headless Linux, whose XDG Trash folder is there since the first thing moved into it) the folder SHALL go to Topics' own,
`~/.topics/removed-folders`, an expired quarantine included: one door (`trash_door`) serves the
timed roads, the ends of a card and the dispatcher's clean-up. In by rename only, so a folder on another
disk stays; without what `worktree-slim.ts` can rebuild; with a card that says where it came from, its
repository, branch, commit, card and time, and the commit held by a ref. It SHALL be deleted for good only from in there, only
when Topics wrote its card, never through a link: 7 days after the time on disk or, while free disk is
under `worktree_disk_floor_gb`, the oldest first and never before Topics has been on for 24 hours with the
entry in there. A time in the future waits.
`list` does not stop this deletion, the switch-off file does. A folder that stays after its lock was lifted SHALL
get it back with the same reason.
An entry SHALL leave the list whole or not at all: it SHALL first be renamed, in one step, to `{id}.deleting`,
then its ref removed, then deleted. When the rename is refused (Windows, a file open inside) the entry SHALL
stay whole, with the reason in the log. A `{id}.deleting` is no entry; every round SHALL finish it first, a
hold of the clock included, and only such a real folder whose name starts with an entry's.
It SHALL never delete for good a folder whose work is not published: before every deletion the remotes
themselves are asked, and an entry SHALL stay, with the reason in the log, when its commit is on none of
them (nor on the local main of a project that never publishes), when a remote does not answer, when the
commit cannot be read, or when the folder has a `.git` and its card names no repository and commit. Only
the ends of a card can put a folder with an unpublished commit in there: a timed round and the close of a
card leave it where it is. So a repository with no remote, not marked as never publishing, keeps them all.
Nor SHALL any round delete for good what only the folder holds. Whatever road brings it, a folder SHALL be
looked at as it goes in, while git still knows it: first for a repository inside (its own `.git` apart),
`node_modules` included, before anything is slimmed; then, once what can be rebuilt is out (not `test-results` and
`playwright-report`: what a run of tests showed is on no branch, and a card points at it), with the question
of the timed rounds (`file_only_in_folder`: the ignored files by presence, never by name). What is found
SHALL be written on its card (`only_here`), and so SHALL a question git does not answer and a search that
does not end within a minute. That entry SHALL stay whatever its age, on a full disk too, until a person
takes it back; a card that does not say whether anybody looked SHALL count as one that found something. A
folder that was never a checkout (evidence, an expired quarantine) SHALL be searched for repositories only.
On Linux a folder goes in with whoever works in it, and they go on writing there. So its card SHALL say when
the files were looked at and how many there were (`looked_ms`, `held_files`), and before a deletion, and in the
list, a file written there after that, or more files than there were (one moved in keeps an older date), SHALL
keep the entry as what only it holds does. What the slimming takes by name SHALL NOT count; a folder that cannot
be read through in a minute SHALL. The date the system keeps (`ctime`) SHALL NOT be asked: it moves when another
link to the same file is made or removed, which is how a guard of the disk joins equal files.
Nor SHALL it delete for good a folder whose card is open today (not `done` and not archived), or whose card
cannot be read; a card that no longer exists holds nothing. The card of an entry is the one the folder
served, that of a discarded attempt and of an evidence folder included, an open one first; when the cards
cannot be read as the folder goes in, the folder SHALL stay where it is.
A clock put forward SHALL NOT make the entries old. The time of the last round SHALL be written down in
there (`last-round.json`, whole or not at all). When two rounds are more than 24 hours apart, when the
time went back, or when that note is missing or cannot be read, a hold SHALL open, and while it is open
nothing SHALL be deleted, not even on a full disk. The hold SHALL end once Topics has been on for 24
hours: an interval from one round to the next counts only when it is at most four periods of the round
(two hours), a longer one had Topics closed or the computer asleep and SHALL count nothing; a new jump
while the hold is open SHALL NOT start it over, it only does not count. The round SHALL also be kept in memory,
so that the hold ends while the server is on even if the note cannot be written. A jump forward of less than
24 hours opens no hold, since a computer that was off looks the same: an entry may go that much before its 7
days. For a full disk, which waits for a day only, the note SHALL count the hours on of each entry (`on_for`).
Known limit: two servers with databases of their own over one `~/.topics/removed-folders` read only their own
cards, and one may delete the folder of a card open in the other. One server per home.
Who has only the app SHALL see what is in there and take it back: `GET /api/removed-folders` SHALL give
`own`, true where folders go to Topics' own Trash, and for each folder its id, name, where it was, its card,
its `title`, whether it holds evidence (`files`) or the files of a deleted chat (`chat`, CHAT-DELETE-01: its `from` is empty, and no round deletes it), when it went in, and either when it may be deleted (7 days
after, sooner on a full disk) or why it stays: the sentence, a code (`keptBy`: `card`, `files`, `work`, `clock`, `off`)
and, with `clock`, the hours Topics still has to be on (`holdHours`). The title SHALL be taken as the folder
goes in, since the tie is lost afterwards: of a checkout the title of its card, else the name of its chat; of a
card's evidence the title of the card; of a chat's evidence the name of the chat. A hold of the clock SHALL be
said only of an entry whose 7 days are over, and its sentence SHALL NOT claim the clock was changed: a hold
also opens on a new installation and after a day with the computer off. `POST /api/removed-folders/{id}/restore` SHALL put
it back where it was. Both SHALL be the owner's alone. A checkout SHALL come back registered in git, on
its branch when that still points at its commit and git gives it (no other checkout holds it), else detached
on the commit; with the project's folder no longer there it SHALL come back as it is, unregistered; the restore SHALL refuse when
something is already there, and one that fails half way SHALL leave the entry whole and say what happened.
A restore and a round that deletes SHALL NOT run on an entry together.
An entry that stays for what only it holds (`keptBy: files`), a file that came later included, SHALL be deletable by a person, and by nobody
else: `POST /api/removed-folders/{id}/delete` SHALL take a signature of the person over that very request, and
with no key registered SHALL refuse everybody: the mark of the interface is a header any process can write. It
SHALL refuse before it says whether the folder is there; it SHALL refuse a folder kept by anything else
(an open card, a commit nobody can ask about) and one that goes by itself. Before that gesture the person SHALL
have been shown what would be lost: `GET /api/removed-folders/{id}/inside` SHALL give the files its commit does
not have or has otherwise, ten by name (the repositories first, each as one, then the heaviest), how many they are and what they weigh,
nothing that can be rebuilt; with no project to ask (`toldByGit` false) every file SHALL count. When that
cannot be read there SHALL be no question and no deletion. A commit no branch has SHALL keep its ref: the
person was shown files, and it stays in the project.
What was put back SHALL be written down (`given-back.json`, whole or not at all, dropped after 7 days), and
for 7 days the door into Topics' own Trash SHALL refuse that folder before touching any file of it, saying
who took it back and when: the rounds take up finished work again. Every gate of the cleanup SHALL ask this
first, its preview too: for a folder somebody wanted back no process is stopped, no archive script run and, on
Windows, no name tried. A note that cannot be read SHALL count as empty; one that cannot be written SHALL NOT
stop the restore. The answer to a restore SHALL say when git no longer knows the folder (`outOfGit`).
The working copies of the Settings page SHALL show it under the cleanup preview as «Removed folders», found by
the search: not at all when `own` is false and nothing is in there; the title and one line when `own` is true
and nothing is in there; else one row per folder headed by its title (with none: the name of a working copy,
or that it holds screenshots and test files), a line saying what it is when the heading does not, when it was
removed, its size, one sentence on what happens to it (worded from the code, with the server's sentence as its
tooltip, as the full path is the heading's) and one button that puts it back, with no confirmation. While it works the button
SHALL NOT be pressed again; then the row SHALL say where the folder is, and that git does not see it when its
project is gone; a refusal SHALL be said on the row, with the button usable again. A list that cannot be read
SHALL say so with «Retry». No id SHALL be read on the page, its accessible names included. The notice of the first round SHALL say where a folder is taken back from when
folders go to Topics' own Trash, and SHALL NOT say that the computer has no Trash.

On every installation the first round of `saved` SHALL only list, and tell once in the app's
notices, restarts included, how many folders, how much space and how to switch it off. It SHALL
remove nothing for 24 hours after that, counted from the time kept on disk: a restart neither
restarts nor shortens them, a clock set back only lengthens them. A notice that was not written
does not start them. Where the system has no Trash the notice SHALL say that the
folders go to Topics' own, and that it deletes them for good and when. `list` SHALL win wherever it is written: the setting, the environment of whoever
runs, the server's environment for the nightly command. The switch-off file
(`~/.topics/worktree-sweep/disabled`) SHALL hold every road.

Before a folder goes its path, repository, branch and commit SHALL be on disk
(`~/.topics/worktree-sweep/removals.jsonl`); when that line cannot be written the folder
SHALL stay, and a removal refused after it SHALL take its line back, so the register only
holds what went. A detached HEAD whose commits are on no branch SHALL keep the folder in every
round, a pull request's head on the remote included, and the reason SHALL be in the log and
in the report. Every round SHALL leave a report: removed (with the archive refs and the command
that puts the folder back), kept and why, free disk before and after. Every one of these passes SHALL first put under a ref the commits only the
folder reaches (reflog, autostash, private refs), and keep the folder when it cannot.

The same saving SHALL hold for every other automatic removal, inside `worktreeManager.delete`
so that no caller can skip it: after a land, a losing attempt, a dispatcher clean-up. Those
are the normal end of a piece of work, so `list` does not stop them. When the commits cannot
be saved, folder, row and branch SHALL stay and the reason SHALL be told (on the card after a
land, else in the log). The folder SHALL go to the Trash, because what git ignores in it is on no
branch; when the Trash refuses, the card SHALL close all the same, folder, row, branch and lock
SHALL stay, and the card SHALL say why. A folder that went SHALL NOT be announced on the card. It SHALL be done before any process inside is stopped. Only a
person's explicit discard skips it.

Every worktree KEPT SHALL carry a normalized reason. Without it, thirty-eight
kept worktrees were invisible — no line, no why, and growing on the disk.

An error inside the pass SHALL NOT propagate: the sweep must never take the
server down with it.

#### Scenario: uncommitted work on a closed task
- **GIVEN** a `done` or archived task whose worktree holds real uncommitted changes
- **THEN** the action SHALL be `keep`, with the task's `topics:` lock left in place
- **AND** nothing SHALL be committed for it: the person who closed the card decides what those files are (card 06f34e5c, 2026-12-18)

#### Scenario: the branch was deleted after a squash merge
- **GIVEN** `saved`, a clean folder whose branch the remote has deleted, and whose tip the remote keeps in `refs/pull/7/head`
- **THEN** its commits SHALL count as published and the folder MAY go
- **AND** a commit made after that tip SHALL keep it

#### Scenario: a process nobody registered works in the folder
- **GIVEN** a clean folder already on main, no card, and a shell or a script started outside Topics in one of its subfolders
- **THEN** the folder SHALL stay and the plan SHALL read `processo nella cartella: <command>`
- **AND** the same if it walks in after the pass began; once it ends the folder SHALL go

#### Scenario: list only
- **GIVEN** `worktree_gc_mode` set to `list`, and a folder the plan would remove
- **THEN** a pass SHALL log it, remove no folder and write no ref; with `remove` the same folder SHALL go

#### Scenario: the nightly command on list
- **GIVEN** `worktree_gc_mode` on `list` or unreadable, an orphan worktree and an idle one
- **WHEN** `scripts/worktree-orphans.ts --apply` runs
- **THEN** it SHALL print the plan, remove neither folder and write no ref; with `remove` both SHALL go, and a commit only their reflog reached SHALL survive `git gc --prune=now`

#### Scenario: nobody chose a mode
- **GIVEN** `worktree_gc_mode` unset and a clean folder whose commits are all on its remote, no card, no agent, nobody inside
- **THEN** the folder SHALL go, its branch SHALL stay, and the command in the report SHALL put it back on the same commit
- **AND** with one commit on its local branch only, the folder SHALL stay whole, no ref SHALL be written, and the report SHALL read `commit non pubblicati: 1`

#### Scenario: a project that never publishes
- **GIVEN** `publish_mode = none` and a clean folder whose commits are in the local `main` and on no remote
- **THEN** the folder MAY go; with a commit outside `main` it SHALL stay, and on a publishing project the local `main` SHALL count for nothing

The worktrees together SHALL hold at most `TOPICS_WORKTREES_MAX_GB` (default 40, 0 = no cap) of their OWN bytes, what removing
them gives back: an APFS clone's shared blocks SHALL NOT count. Over it, the whole round SHALL remove through the same sweep the
folders of no card or of a `done` one, the oldest first, until under; the others SHALL stay, and a round that ends over the cap
SHALL say so in the log. The pass at a birth SHALL NOT weigh.

The weights SHALL survive a restart (`disk-weights.json` in the folder of the cleanup; missing or unreadable = none known).
A round SHALL weigh at most 20 folders, the never weighed first, then the oldest weights over 6 h; it SHALL remove nothing
until every counted folder has a weight, and SHALL weigh a folder again right before removing it.

#### Scenario: over the disk cap
- **GIVEN** more own bytes than the cap, three finished folders, one with an open card, one with somebody inside, one with unsaved work
- **THEN** the oldest finished SHALL go until under the cap, and the other three SHALL stay

#### Scenario: a file nobody else has, in a folder that looks regenerable
- **GIVEN** a clean, published folder and `out/video.mp4`, `build/notes.docx` or `run.log`, all ignored
- **THEN** the folder SHALL stay and the report SHALL name the first of them

#### Scenario: a repository cloned inside and committed
- **GIVEN** a clean, published folder with a repository cloned in it and committed, and no `.gitmodules`
- **THEN** the folder SHALL stay, in every mode and on every road: no status shows that clone's commits
- **AND** with the clone's folder empty it MAY go

#### Scenario: a directory git cannot open
- **GIVEN** a folder that is clean for `git status`, which warns that it could not open a directory of it
- **THEN** the folder SHALL stay and the report SHALL carry what git said

#### Scenario: a losing attempt with a file git ignores
- **GIVEN** a losing attempt whose folder holds `out/final.mp4`, ignored
- **WHEN** the folder is removed
- **THEN** it SHALL be in the Trash with that file in it, and one the Trash refuses SHALL stay with its row and branch

#### Scenario: a file written while the last question is being answered
- **GIVEN** a folder judged saved, and a file written in it during the last read of the processes
- **THEN** the folder SHALL stay with the file in it

#### Scenario: the first round
- **GIVEN** nobody chose a mode and nobody has been told
- **THEN** the round SHALL remove nothing and leave one notice; a restart SHALL NOT add another; the first round 24 hours after the notice SHALL remove

#### Scenario: the Trash refuses, or there is none
- **GIVEN** a folder that may go, under the lock `topics:<name>`, and a Trash that answers with an error or sits on another disk
- **THEN** the folder SHALL stay whole under the same lock with the same reason, and the report SHALL name the cause

#### Scenario: an agent clears the person's list
- **GIVEN** `worktree_gc_mode` set to `list` and an unsigned request that sets it to null, `saved` or `remove`
- **THEN** the answer SHALL be 403 and the setting SHALL stay `list`

#### Scenario: the end of a piece of work
- **GIVEN** a commit only the folder's reflog reaches, and a land, a losing attempt or a dispatcher clean-up that removes the folder
- **THEN** the folder SHALL go and the commit SHALL survive `git gc --prune=now`; when no ref can be written the folder SHALL stay with the reason

#### Scenario: a file git ignores, at the end of a card
- **GIVEN** a folder with an ignored `out/video.mp4` only it has, and a land or a losing attempt
- **THEN** the folder SHALL be in the Trash with the file in it; with no Trash, or one that refuses, it SHALL stay and a comment on the card SHALL say why

#### Scenario: a headless node whose Trash folder is already there
- **GIVEN** a Linux server with no desktop session, and a `~/.local/share/Trash` that something was moved into once
- **WHEN** a finished folder goes, and when a person deletes a chat
- **THEN** both SHALL go to Topics' own Trash, and what the other one already holds SHALL be left as it is

> Tests: `native/server-files/src/trash.rs`, `a_trash_folder_with_nobody_at_a_desktop_is_no_trash`.

#### Scenario: a node with no Trash of its own
- **GIVEN** a headless Linux or a Windows, and a folder a land, a clean-up or a timed round takes away
- **THEN** it SHALL be in `~/.topics/removed-folders` with its card; it SHALL be put back on its commit from the app's server; 7 days later it SHALL be gone for good, and nothing outside that folder with it
- **AND** with `worktree_gc_mode` on `list` the entries over their time SHALL still go, and with the switch-off file none SHALL
- **AND** a card that closes while a process works in its folder SHALL leave the folder there; once the process is over a later attempt SHALL move it

> Tests: `native/server-app/src/wire/worktrees/tests.rs`, `where_there_is_no_trash_a_closed_cards_folder_goes_to_topics_own_for_seven_days`, `the_switch_off_file_holds_topics_own_trash_and_list_does_not`, `a_closed_cards_folder_somebody_works_in_stays_until_they_are_done`; `native/server-worktrees/tests/own_trash.rs` (the rules).

#### Scenario: work published nowhere, in Topics' own Trash
- **GIVEN** an entry whose commit is on no remote, eight days old, a year old, or on a disk that is full
- **WHEN** the round that empties that Trash passes
- **THEN** the folder SHALL be there, whole; once its commit is on the remote, and the remote answers, the next round SHALL delete it
- **AND** a clone of its own in there, or a commit git no longer has, SHALL stay whatever its age

> Tests: `native/server-worktrees/tests/saved.rs`, `a_folder_whose_work_is_published_nowhere_is_never_deleted_for_good` and `a_repository_whose_commit_cannot_be_asked_about_is_never_deleted_for_good`; `native/server-app/src/wire/worktrees/tests.rs`, `the_round_of_the_server_never_takes_work_published_nowhere`.

#### Scenario: work only an ignored folder holds, in Topics' own Trash
- **GIVEN** a finished card whose folder has, under an ignored `out/`, a video and a repository with a commit never published
- **WHEN** the card ends, and the rounds of eight days pass, with room on the disk and on a full one
- **THEN** the folder SHALL have gone in, and SHALL still be there, whole, with the reason on its card
- **AND** a repository under `node_modules` SHALL be found before the slimming, and kept with the folder
- **AND** a `test-results` or a `playwright-report` git ignores SHALL go in with the folder, whole, and keep it
- **AND** a folder left with only what can be rebuilt SHALL go in time, with no reason on its card

> Tests: `native/server-worktrees/tests/lifecycle.rs`, `work_only_in_an_ignored_folder_is_never_deleted_for_good`; `native/server-worktrees/tests/own_trash.rs`, `a_folder_goes_in_with_what_only_it_had_and_says_where_it_came_from`, `a_repository_inside_is_found_before_anything_is_taken_out`, `what_a_run_of_tests_showed_goes_in_with_the_folder`, `a_folder_with_only_what_can_be_rebuilt_waits_for_nobody`, `a_doubt_about_what_is_only_there_counts_as_something_found`.

#### Scenario: a process that goes on working in a folder after it went in
- **GIVEN** a headless Linux, and a folder in Topics' own Trash with a process still at work in it
- **WHEN** the process writes a file there, or copies one in with its old date, and eight days of rounds pass, on a full disk too
- **THEN** the folder SHALL still be there, whole, and the reason SHALL name the file
- **AND** a `node_modules` it filled again SHALL hold nothing, nor a link made or removed elsewhere; once the file is gone the folder SHALL go in time

> Tests: `native/server-worktrees/tests/own_trash_late.rs`, `work_that_arrives_after_the_folder_went_in_keeps_it`.

#### Scenario: a person deletes a folder that waits for them
- **GIVEN** an entry kept for an ignored `out/` with a video and a repository, on a commit no branch has
- **WHEN** its owner presses «Elimina» in the settings
- **THEN** the question SHALL name the repository and then the heaviest files, say how many they are and what they weigh, and that the commits of the repository go with it
- **AND** once confirmed the folder SHALL be gone and the commit SHALL still be in the project
- **AND** the same request from an agent, or with no signature, SHALL answer 403 and delete nothing; for an entry whose card is open, or that goes in time, 409

> Tests: `native/server-worktrees/tests/own_trash.rs`, `what_waits_for_a_person_names_what_git_does_not_have`, `a_person_deletes_the_files_they_were_shown_and_never_a_commit`; `native/server-app/src/wire/worktrees/gate/removed_folders.rs`, `only_a_signed_person_deletes_a_folder_and_only_one_that_waits_for_them`; `tests/contract/person-routes.test.ts`; `tests/e2e/settings-removed-folders.spec.ts`.

#### Scenario: a full disk and a clock put ahead by less than a day
- **GIVEN** an entry an hour old on a full disk, and the clock put 23 hours ahead
- **THEN** it SHALL stay until Topics has been on for a day with it in there

> Tests: `native/server-worktrees/tests/own_trash.rs`, `on_a_short_disk_a_day_is_a_day_of_topics_on`.

#### Scenario: a card opened again, its folder in Topics' own Trash
- **GIVEN** the checkout of a discarded attempt and the evidence folder of another card, both in there and over 7 days old
- **WHEN** their cards are open as the round passes
- **THEN** both SHALL stay; once the cards are done, archived or gone, the next round SHALL delete them

> Tests: `native/server-worktrees/tests/saved.rs`, `the_folder_of_a_card_that_is_open_again_is_never_deleted_for_good`; `native/server-app/src/wire/worktrees/tests.rs`, `the_door_names_the_card_of_a_folder_and_an_open_card_holds_it`.

#### Scenario: the clock of the computer jumps
- **GIVEN** entries one and two days old, and the clock put seven days ahead while the server is on
- **WHEN** the rounds pass, on a full disk too, and the clock is then put right
- **THEN** nothing SHALL be deleted
- **AND** the first round ever, a note nobody can understand and a computer off for ten days SHALL hold the same way

#### Scenario: a night with the computer off during a hold
- **GIVEN** a hold open for half an hour, the computer then off for 14 hours
- **THEN** nothing SHALL be deleted until Topics has been on for 23 and a half hours more

> Tests: `native/server-worktrees/tests/own_trash.rs`, `a_night_with_the_computer_off_does_not_count_towards_the_hold`.

#### Scenario: a computer that is on for a few hours every other day
- **GIVEN** an entry over 7 days old and a server started eight times, two days apart, for three hours
- **THEN** the hold SHALL end with the eighth start, and the entry SHALL go

> Tests: `native/server-worktrees/tests/own_trash.rs`, `a_clock_put_seven_days_ahead_deletes_nothing_and_nothing_is_lost_once_it_is_right_again`, `the_first_round_ever_holds_until_topics_has_been_on_for_a_day`, `a_note_of_the_last_round_nobody_can_understand_opens_a_hold`, `a_computer_off_for_ten_days_holds_before_it_deletes`, `eight_starts_of_three_hours_are_enough_for_the_hold_to_end`, `the_hold_ends_while_the_server_is_on_even_if_nothing_can_be_written_down`.

#### Scenario: a folder taken back
- **GIVEN** a checkout in Topics' own Trash, whether git still names its registration or not
- **WHEN** its owner asks for it back
- **THEN** it SHALL be where it was with every file, registered, on its branch and clean for `git status`
- **AND** with the branch moved or deleted it SHALL be detached on its commit, and the branch left as it is
- **AND** with anything already at that place, or with a step of git that fails, the answer SHALL say why and the entry SHALL be whole
- **AND** a guest, a node, a screen or a caller with no identity SHALL NOT reach either route

> Tests: `native/server-worktrees/tests/own_trash.rs`, `a_folder_taken_out_is_where_it_was_registered_in_git_and_on_its_branch`, `a_branch_that_moved_or_is_gone_leaves_the_folder_detached_on_its_commit`, `a_restore_leaves_alone_what_is_already_there`, `a_restore_that_fails_half_way_leaves_the_entry_whole`, `what_is_shown_says_when_a_folder_goes_or_why_it_stays`; `native/server-app/src/wire/worktrees/tests.rs`, `the_owner_sees_what_topics_own_trash_holds_and_puts_a_folder_back`; `native/gate/tests/removed_folders.rs`, `only_the_owner_gets_to_the_removed_folders`.

#### Scenario: a deletion that cannot be carried out in one piece
- **GIVEN** an entry over its time with a file held open inside it, or whose rename is refused
- **WHEN** the round passes
- **THEN** every file SHALL still be there and the entry listed; once the rename succeeds a later round SHALL delete it
- **AND** what an interrupted deletion left as `{id}.deleting` SHALL NOT be listed nor restored, and the next round SHALL delete it, while a folder somebody else named `mine.deleting` SHALL stay

> Tests: `native/server-worktrees/tests/own_trash.rs`, `what_a_deletion_left_behind_is_no_entry_and_the_next_round_finishes_it`, `an_entry_that_cannot_be_taken_out_stays_whole` (Unix), `a_file_held_open_keeps_the_whole_folder_until_it_is_closed` (Windows).

#### Scenario: a folder taken back is not taken again
- **GIVEN** the evidence folder of a closed card, put back by its owner
- **WHEN** the round takes up the folders of closed cards, within 7 days
- **THEN** it SHALL stay where it is, whole, and the card SHALL say that a person took it back
- **AND** a checkout taken back SHALL be answered for before its processes are read, its name tried or a line written
- **AND** after 7 days the door SHALL take it again

> Tests: `native/server-worktrees/tests/own_trash.rs`, `a_folder_given_back_to_a_person_is_left_alone_for_seven_days`, `a_note_of_what_was_given_back_that_cannot_be_kept_stops_neither_way`; `native/server-app/src/wire/worktrees/tests.rs`, `an_evidence_folder_given_back_is_left_where_it_is_by_the_round`; `native/server-worktrees/tests/card_close.rs`, `a_checkout_given_back_is_left_alone_before_anything_is_tried`.

#### Scenario: a folder taken back while its branch is in use
- **GIVEN** a card opened again that holds the branch of the entry in another checkout
- **WHEN** the owner asks for the folder back
- **THEN** it SHALL be back, detached on its commit, and the other checkout and the branch SHALL be as before

> Tests: `native/server-worktrees/tests/own_trash.rs`, `a_branch_another_checkout_holds_leaves_the_folder_detached`.

#### Scenario: a folder taken back after its project moved
- **GIVEN** an entry whose repository was renamed or deleted
- **WHEN** the owner asks for the folder back
- **THEN** it SHALL be where it was with every file, not registered in git, and the answer SHALL say so

> Tests: `native/server-worktrees/tests/own_trash.rs`, `a_project_that_moved_still_gives_the_folder_back`; `native/server-app/src/wire/worktrees/tests.rs`, `the_owner_sees_what_topics_own_trash_holds_and_puts_a_folder_back`.

#### Scenario: what the list of Topics' own Trash says of a folder
- **GIVEN** a checkout and the evidence of a chat with no card, and a hold of the clock with one entry over its 7 days and one not
- **THEN** both folders of the chat SHALL go in under its name, and only the entry over its time SHALL be kept by `clock`

> Tests: `native/server-app/src/wire/worktrees/tests.rs`, `a_chats_folders_go_in_under_the_name_of_the_chat`, `the_owner_sees_what_topics_own_trash_holds_and_puts_a_folder_back`; `native/server-worktrees/tests/own_trash.rs`, `what_is_shown_says_when_a_folder_goes_or_why_it_stays`.

#### Scenario: who has only the app sees Topics' own Trash and takes a folder back
- **GIVEN** folders in Topics' own Trash: one with its time to come, one of an open card, one with work published nowhere, one over its time and held by the clock, a checkout and the evidence of a chat with no card
- **WHEN** the owner opens the working copies in Settings
- **THEN** each row SHALL say, in the app's language, whose work it was and when it is deleted or why it stays, never an id
- **AND** the button of a row SHALL put its folder back and say where, and a refusal SHALL say why
- **AND** with nothing in there the section SHALL be one line where `own` is true, and not there at all where it is false

> Tests: `client/src/components/SettingsPage/agents/removedFoldersModel.test.ts`; `tests/e2e/settings-removed-folders.spec.ts`; `native/server-app/src/wire/worktrees/tests.rs`, `the_owner_sees_what_topics_own_trash_holds_and_puts_a_folder_back`, `where_there_is_no_trash_a_closed_cards_folder_goes_to_topics_own_for_seven_days`; `native/server-worktrees/tests/saved.rs`, `the_first_round_only_tells_and_the_next_day_it_acts`.

#### Scenario: nobody can say who is inside
- **GIVEN** a process list that fails, expires, or lacks a living process of the same user
- **THEN** the folder SHALL stay with `processi non leggibili (<who>: <error>): nel dubbio resta`, and the log SHALL name that process

#### Scenario: an ignored file only the folder has
- **GIVEN** a closed card, or no card, and a clean folder with a `.env` that the main checkout lacks or has with other contents
- **THEN** the folder SHALL stay and the plan SHALL read `file ignorato suo: .env`
- **AND** with an identical `.env`, or only `openspec/coverage-map.json`, the folder SHALL go

#### Scenario: clean but unmerged
- **GIVEN** a clean worktree whose branch is not in `main`
- **THEN** the action SHALL NEVER be `reap`

#### Scenario: squash-merged pull request, main edited the same files since
- **GIVEN** a branch whose pull request is MERGED into the default branch
- **AND** every file the branch changed is identical in the merge commit, also
  counting the branch replayed on `main` as it was just before the merge, whose
  whole tree SHALL then equal the merge commit, so that later work moved by a
  rename on `main` still counts
- **AND** commits added to the pull request that the branch is only behind SHALL
  NOT count as a difference
- **THEN** it SHALL count as on `main`: no warning, folder and branch cleaned
- **AND** one differing file SHALL keep the branch and be named in the warning
- **AND** a `topics/*` branch already left without a worktree, held by no open
  card, SHALL be judged by the same rule
- **AND** one pass SHALL judge at most 100 of them per repository, and the next
  one SHALL resume where it stopped, also after a restart
- **AND** a branch without a merged pull request SHALL NOT count toward that bound
- **AND** a project in a subfolder of its repository SHALL be judged on the same
  files as one at its root

#### Scenario: the branch took main again after the merge
- **GIVEN** a merged pull request whose merge commit is an ancestor of the branch
- **THEN** only what differs from the point the branch shares with `main` SHALL
  count as the branch's own: nothing of its own counts as on `main`, and one
  such file keeps the branch

#### Scenario: main took the merged changes back
- **GIVEN** a merged pull request and a later commit on `main` that restores a
  file to what it was before the merge
- **THEN** the branch SHALL be kept and that file named

#### Scenario: list-only and saved mode and the branches with no worktree
- **GIVEN** the mode in force is `list` or `saved`, where the branch always stays
- **THEN** the pass SHALL delete no such branch: only `remove` does
- **AND** the ones that would be SHALL appear in the pass log and in the cleanup preview

#### Scenario: the cleanup deletes a branch and no work goes with it
- **GIVEN** a commit added after the merge, an untracked or ignored file, a
  detached HEAD, a stash, a branch another open card names, or a GitHub that does
  not answer
- **THEN** after the pass the work SHALL still be reachable

#### Scenario: the probe cannot answer
- **GIVEN** a worktree whose `git status` exits non-zero
- **THEN** it SHALL be treated as dirty, and kept with a reason

#### Scenario: an agent is working
- **GIVEN** a task with a live turn
- **THEN** the worktree SHALL be kept regardless of every other condition

#### Scenario: abandonment is bounded and narrow
- **GIVEN** a worktree idle beyond the abandonment threshold
- **THEN** it SHALL be abandoned ONLY when the task is `in_progress`, the
  worktree is clean, and the checkout is not detached
- **AND** a threshold of zero or less SHALL disable abandonment entirely

### Requirement: WORKTREE-10 — A directory is not a commit

When a branch cannot be landed but still exists, the sweep SHALL free the
CHECKOUT and leave the branch alone. Removing a working directory does not touch
a single commit as long as a ref still reaches it — and until this distinction
existed the only two answers were "destroy everything" and "touch nothing",
which on 2026-08-11 meant 77 worktrees and 33.9 GB held alive for "unmerged
commits" that were never at risk.

Before freeing the checkout the system SHALL STAMP the delivery branch on the
card, and SHALL do it BEFORE the removal, while the branch name is still known.
The stamp SHALL be a write that sets only the branch: it SHALL NOT clear an
existing delivery commit, diffstat or landing verdict. Without the stamp the
chain task → topic → worktree breaks, the land finds no branch, and the card
closes without merging anything — a fix was lost twice that way.

After freeing, the card SHALL receive a note naming the branch and the commands
to reach the work.

A folder may sit on ANOTHER local branch than the one its row names. Its commits
are safe with the repository, not only with the folder: the sweep SHALL pin that
branch's tip under `refs/topics/archive/custody/` too, SHALL free the checkout and
SHALL NOT delete that branch. A ref that cannot be written SHALL keep the folder. A
DETACHED HEAD with commits not on `main` SHALL keep it as well: nothing else reaches
them. A folder on another branch SHALL NOT read as landed because the stored branch
is on `main` or because its tip is archived, and an open card (review, or idle past
the abandonment threshold) SHALL keep it. The note SHALL name the branch the folder
was on; a stored branch that no longer exists SHALL NOT be stamped.

A folder may also be the only one to remember some commits: its detached HEAD, its HEAD
reflog, the autostash of a stopped rebase, its private refs (`refs/worktree`,
`refs/bisect`). The HEAD of the folder itself, or of another worktree, SHALL NOT count as
keeping a commit; the main checkout's does. Right
before the removal, inside the manager's queue, the sweep SHALL pin those no ref reaches
under ONE ref `refs/topics/archive/salvage/<row>/<commit>`, so that `git gc --prune=now`
keeps them, and then the folder SHALL go. When they cannot be read or the ref cannot be
written the folder SHALL stay and the plan SHALL say so. A submodule keeps its own
repository in the worktree's private folder: a folder that ever initialised one SHALL stay,
and so SHALL one with an ignored file only it has, on every automatic removal.

A free-checkout that fails SHALL fall back to keeping the worktree.

#### Scenario: unmergeable, branch alive
- **GIVEN** a terminal task, a clean worktree, a branch that is not in `main`
- **THEN** the directory SHALL be removed and the branch SHALL survive
- **AND** the branch SHALL still resolve, and its files SHALL still be readable
  through git

#### Scenario: a commit only the folder's reflog reaches, or an autostash
- **GIVEN** a clean folder that left a commit on a detached HEAD for another branch, or whose rebase stopped with `--autostash`
- **THEN** the folder SHALL go and the commit, or the unsaved change, SHALL still be readable in the repository after `git gc --prune=now`

#### Scenario: the folder is on another branch
- **GIVEN** a terminal task or no task, a clean folder on a local branch that is not the row's and not in `main`
- **THEN** the folder SHALL go, that branch SHALL survive and an archive ref SHALL hold its tip
- **AND** with a detached HEAD, unsaved files, a live session or an unwritable ref the folder SHALL stay

#### Scenario: the stamp comes first
- **GIVEN** a worktree about to be freed
- **THEN** the delivery branch SHALL be written to the card BEFORE the removal
- **AND** the write SHALL leave an existing delivery commit and landing verdict
  untouched, so the card stays inside the landing audit

### Requirement: WORKTREE-11 — The residue is put somewhere safe before the door closes

When an ORPHAN worktree (no task claims it) holds uncommitted work that the
sweep would otherwise have to keep forever, the system SHALL be able to commit
that work to its own branch,
so the directory stops being the only copy. Measured 2026-08-19: 191 worktrees,
none collected, 137 held for "uncommitted changes", roughly 6 GB duplicated
forever under closed tasks.

The commit SHALL carry the fixed subject `Residuo non committato, messo al
sicuro dalla potatura`, and its body SHALL say what it is NOT: not a delivery,
through no gate, reviewed by nobody. It SHALL NOT count as the task's own work
anywhere the task's commits are listed (LAND-02).

The system SHALL REFUSE to commit — and say so, rather than falling through to a
reap — when the worktree is in the middle of a git operation (merge,
cherry-pick, revert, rebase), when `HEAD` is detached, when the index carries a
conflict even with no operation ref present (a failed `stash pop` looks exactly
like that), when the folder sits on a branch that is not the row's own, or when the
tree is clean (an empty commit is not a rescue).

The detached check SHALL be asked with `symbolic-ref HEAD`: the alternative
exits zero even on a path that does not exist, and was a check that checked
nothing.

The commit SHALL respect `.gitignore` and SHALL bypass hooks: a red gate here is
EXPECTED — this is a rescue, not a delivery.

#### Scenario: dirty orphan worktree
- **GIVEN** a worktree no task claims, with uncommitted changes and a live branch
- **THEN** the changes SHALL be committed with the fixed subject
- **AND** only then MAY the checkout be freed
- **AND** a `done` or archived task's dirty worktree SHALL NOT be committed: WORKTREE-09 keeps it

#### Scenario: a conflict with no operation in progress
- **GIVEN** a worktree whose index carries conflict markers after a failed `stash pop`
- **THEN** the commit SHALL be refused

#### Scenario: nothing to rescue
- **GIVEN** a clean worktree
- **THEN** no commit SHALL be created

### Requirement: WORKTREE-12 — The abandonment notice never contradicts itself

When the system unbinds or abandons a worktree it SHALL write a note on the card,
and that note SHALL describe the branch in one of THREE states: `present`,
`gone`, or `unverified`. `unverified` SHALL NOT be rendered as reassurance — it
means nobody looked.

A fixed sentence is forbidden. The historical failure this rule comes from
(task `5770b9de`) said, in the same line, that the branch did not exist and that
it was intact with nothing lost.

When the branch is present the note SHALL count the commits beyond `main`, SHALL
say plainly when there are none to recover, and SHALL admit when the count is
not obtainable instead of inventing a number. When the branch is gone the note
SHALL point at `git reflog` and `git fsck --lost-found`.

A card in `review` SHALL STAY in review: unbinding its dead worktree SHALL NOT
send it back to the backlog — it is waiting for a person, and the sweep is not
that person. When the branch is gone BECAUSE the work landed, the note SHALL
explain the landing rather than raise an alarm.

#### Scenario: the branch survived
- **GIVEN** an abandoned worktree whose branch still exists with commits beyond `main`
- **THEN** the note SHALL name the branch and how many commits it holds

#### Scenario: nobody could look
- **GIVEN** an abandoned worktree with no repo path
- **THEN** the state SHALL be `unverified`, and the note SHALL say the branch was
  NOT verified and how to check by hand

#### Scenario: the branch is gone because it landed
- **GIVEN** a card in review whose branch was deleted by a successful land
- **THEN** the card SHALL stay in review
- **AND** the note SHALL explain the landing instead of warning about a lost branch

### Requirement: WORKTREE-13 — A worktree is born able to compile the desktop crate

A newly created worktree SHALL be given the Tauri sidecars of the main checkout
(`desktop-tauri/src-tauri/binaries/`), because git does not track them and
`tauri-build` refuses to compile without them: without this step no agent can
prove a Rust change builds, nor notice it broke the build, and the first place a
mistake appears is Windows CI.

The provisioning SHALL be a CLONE and not a link wherever the filesystem shares
blocks (`cp -Rc`, `--reflink=auto`), so that a build run inside the worktree
cannot write through into the real checkout. A link SHALL be used only as a
fallback. The step SHALL be best effort: it SHALL NOT prevent a worktree from
being born, and a main checkout without sidecars is a normal state, not a
failure.

The ignore rule for that path SHALL match a SYMLINK as well as a directory. This
is the half that is forgotten: with the trailing-slash form a provisioned link
shows up as untracked, and one `git add -A` commits an absolute home path into a
public repository.

When the sidecars are absent the failure SHALL be legible: a check SHALL name
the missing setup and exit with the NOT MEASURED code (97) instead of letting a
setup problem read as a compile error.

#### Scenario: a fresh worktree
- **GIVEN** a main checkout that holds the sidecars
- **WHEN** a worktree is created
- **THEN** the worktree SHALL hold them too, and `git status` SHALL stay clean

#### Scenario: nothing to hand over
- **GIVEN** a main checkout without sidecars
- **THEN** the worktree SHALL still be created, and the step SHALL report that
  there was no source

#### Scenario: run twice
- **GIVEN** a worktree that already holds the sidecars
- **THEN** the provisioning SHALL leave them alone and report them present

### Requirement: WORKTREE-14 — A sub-agent can be born in a worktree of its own

A sub-agent spawned by another session SHALL be able to run in its OWN checkout
instead of the parent's directory, and that checkout SHALL be born through the
same path a board card uses: a branch worktree of the parent's project, based on
the integration branch by WORKTREE-08, materialised through WORKTREE-01 and
awaited until it is `ready`.

The isolation SHALL be opt-in. Without it the child keeps today's behaviour and
inherits the parent's working directory: a checkout is roughly 600 MB, and a
cost paid by every chat that delegates anything is not a cost anyone chose.

The project SHALL be resolved from a directory, in order: the requested working
directory, the parent's, then the working directory of the parent's topic. A
directory that is ITSELF a worktree SHALL resolve to the project that worktree
belongs to, because the parent may well be a card's agent already standing in
one. When no directory names a project the request SHALL be refused, and the
refusal SHALL name the path it could not place.

While a live session stands inside a worktree directory, the sweep SHALL keep
it, and SHALL ask that question BEFORE every other one. A worktree born minutes
ago holds no commits and belongs to no task, which is exactly the shape the
sweep reaps: without this rule the directory disappears under a child that is
still working in it.

When the child exits, nothing SHALL be deleted on the spot. The checkout stops
being live and the ordinary sweep judges it by WORKTREE-09 and WORKTREE-10: a
child that committed nothing is reaped, a child that committed keeps its branch
and loses only the directory. The parent SHALL NOT merge, land, or run git on
the child's branch.

The parent SHALL be told the branch: at spawn, in the list of its agents, when
it stops one, and in the exit report the chat receives. A parent that cannot
name the branch cannot read the work, and the work is the only reason the child
had a directory of its own.

#### Scenario: two children of the same parent do not share a directory
- **GIVEN** a parent session in a project, and two sub-agents spawned with
  worktree isolation
- **THEN** each child SHALL get its own directory and its own branch, both based
  on `refs/heads/main` even when the shared checkout stands elsewhere
- **AND** the same file written and committed in both SHALL differ between the
  two branches, with the integration branch untouched

#### Scenario: the parent is itself standing in a worktree
- **GIVEN** a parent whose working directory is a registered worktree, not a
  project path
- **THEN** the project SHALL be resolved through that worktree's project
- **AND** a directory that matches neither SHALL be refused with a message
  naming that path

#### Scenario: the sweep does not reap under a live child
- **GIVEN** a worktree with no task bound to it and a live session whose working
  directory is inside it
- **THEN** the sweep SHALL keep it, with the reason naming the live session
- **AND** that question SHALL be asked before the branch, the disk or the task
  are looked at

#### Scenario: after the child exits the ordinary rules decide
- **GIVEN** a worktree whose child has exited, leaving no live session inside
- **THEN** no immediate deletion SHALL happen because of the exit
- **AND** the next sweep SHALL judge it by WORKTREE-09 and WORKTREE-10

#### Scenario: the parent reads the branch
- **GIVEN** a sub-agent born in a worktree
- **THEN** the spawn answer, the agent list and the stop answer SHALL each name
  its branch
- **AND** a sub-agent without a worktree SHALL leave all three exactly as they
  are today

### Requirement: WORKTREE-15 — A new worktree is ready to use

A new worktree SHALL receive the untracked files its project selects in
`.worktreeinclude` at the project root, written with gitignore syntax: a card on
a project that needs `.env` cannot start without it, and git never copies it.
Only untracked files SHALL be copied. A pattern containing `..` SHALL make the
whole file refused, and a symlink, or a file that resolves outside the project
root, SHALL be skipped and logged. A failure while copying SHALL NOT cost the
card its worktree.

A project MAY declare three commands in `.topics/worktree.json`, all optional:
`setup`, `run` and `archive`, each as `{ "command": "...", "args": [...] }`.
`setup` SHALL run when the worktree is created, after the included files and the
dependencies, with a timeout of 120 s by default and 300 s at most, so that it
fits inside the agent's readiness wait. Its outcome (succeeded, failed or timed
out, the exit code, and the last 20 lines of output) SHALL appear in the card's
thread, and a failure SHALL NOT stop the turn. `run` SHALL join the project's
script runner. `archive` SHALL run before the worktree is removed.

Each worktree SHALL have a port, handed to every command above and to the
script runner as `TOPICS_PORT`. The port SHALL be the same after a server
restart, and two worktrees SHALL have different ports. Ports SHALL be claimed
oldest first, by creation time: a newcomer whose hash lands on a taken port
takes the next free one and never moves the port of a worktree whose server may
already be running.

#### Scenario: a card finds its `.env` and its setup done
- **GIVEN** a project whose `.worktreeinclude` lists `.env` and whose
  `.topics/worktree.json` declares a `setup`
- **WHEN** a card launches in a new worktree
- **THEN** the worktree SHALL contain the project's `.env`, and no tracked file
  SHALL have been copied by the include step
- **AND** the card's thread SHALL say the setup succeeded, with its last lines

#### Scenario: nothing leaves the project root
- **GIVEN** a `.worktreeinclude` with a pattern containing `..`, or a selected
  path that is a symlink to a file outside the project
- **THEN** no file outside the project root SHALL be copied

#### Scenario: a failed or slow setup leaves a readable outcome
- **GIVEN** a setup that exits with a non-zero code, or runs past its timeout
- **THEN** the outcome SHALL say failed or timed out, with the last lines of
  output, and the turn SHALL start anyway

#### Scenario: ports are distinct and stable
- **GIVEN** two worktrees of the same project
- **THEN** they SHALL have different ports, and each SHALL keep its port after
  the server restarts
- **AND** a newer worktree whose port collides SHALL NOT move the older one

### Requirement: WORKTREE-16 — A worktree nobody's sweep owns is still swept, and a live one is never touched

The sweep of WORKTREE-01..15 only knows the worktrees Topics made itself. The
ones made by the desktop app, by a sub-agent of Claude Code, or by hand sit in
`git worktree list` with nobody in charge: four of them lived INSIDE the
repository on 2026-10-22, 1.6 GB that every search of the checkout walked. A
second, scheduled pass SHALL read `git worktree list` and treat a worktree as an
orphan only when ALL of these hold: it is not the main checkout, not locked and
not managed by the Topics sweep; no process has its working directory inside; its
tree is clean; nothing happened in it for 7 days; and its branch is an ancestor
of `origin/main` or a merged pull request had exactly the branch tip as its head.
An orphan SHALL go to the Trash and be pruned, never deleted; the branch SHALL
stay. Anything else SHALL be listed with its owner, read from the path, and the
reason it was kept. The pass SHALL print a table and remove nothing unless asked.

#### Scenario: one missing condition keeps the worktree
- **GIVEN** an orphan, with exactly one condition spoiled (main checkout, locked,
  managed, a process inside, uncommitted work, active within 7 days, detached HEAD,
  branch not landed)
- **THEN** the pass SHALL keep it and say why

#### Scenario: the maker is read off the path
- **THEN** a path under `.claude/worktrees/agent-` SHALL be a Claude Code
  sub-agent, one under `.claude/worktrees` a desktop-app session, one in a
  `scratchpad` an agent session, and anything else a worktree made by hand

### Requirement: WORKTREE-17 — Branches of finished cards leave origin on every audit round

On every delivery-audit round the system SHALL delete from origin the branches
whose cards are ALL done or archived and none `unpushed`. A branch contained in
main is deleted outright; one outside main is deleted only after a LOCAL
`archive/<branch>` tag keeps its tip. A branch with an open card, a branch no
card owns, and main itself SHALL stay. The delete SHALL use a lease on the tip
that was read.

#### Scenario: finished card outside main
- **GIVEN** a branch on origin whose only card is done and whose tip is not in main
- **THEN** a local archive tag SHALL be created, then the branch deleted with a lease on that tip

#### Scenario: finished card's name reused by live work
- **GIVEN** a branch on origin whose cards are all done, whose tip is not in main, is not a commit the cards recorded and was committed more than an hour after the last of them closed
- **THEN** the branch SHALL stay on origin, untagged, like a branch no card owns

### Requirement: WORKTREE-18 — A card that declares a wait keeps the branch it worked on

When an agent declares a wait, the card SHALL write the branch of its worktree
into `prior_branch` before the link to the topic is cleared, when that branch
has commits ahead of main. Without commits ahead, the `prior_branch` the card
already had SHALL stay as it was. A rerun then starts from that branch, not
from main.

#### Scenario: wait with commits on the branch
- **GIVEN** a card with an assigned topic whose worktree branch is ahead of main
- **WHEN** the agent declares a wait
- **THEN** `prior_branch` SHALL be that branch, and the topic link SHALL be cleared

#### Scenario: wait with nothing ahead of main
- **GIVEN** a card with `prior_branch` set and a worktree branch with no commits ahead of main
- **WHEN** the agent declares a wait
- **THEN** `prior_branch` SHALL keep its value

### Requirement: WORKTREE-19 — A worktree idle for N days goes, and its regenerable folders go first

On 2026-12-16 `~/.topics/worktrees` held ~215 GB across 253 worktrees while the
nightly job reported "193 worktrees, 0 orphans": WORKTREE-16 only sweeps the
worktrees nobody owns, so an idle worktree with a branch and a card attached was
nobody's job. The same nightly pass (`scripts/worktree-orphans.ts --apply`) SHALL
then read every worktree of every known repository and, by idle time (the latest
of the last commit, the reflog of HEAD and the mtime of the changed files):

- after `slimAfterHours` (default 24) SHALL free the regenerable folders
  (`slimWorktree`: node_modules that are not symlinks, .next, `dist` next to a
  `package.json` without precious files inside, cargo's `target`, test-results,
  playwright-report), keeping the worktree and every file git knows. Cargo's
  `target` next to a `Cargo.toml` SHALL go through `cargo clean --target-dir` when
  cargo is found (`$CARGO`, PATH, then `~/.cargo/bin`, since launchd's PATH is
  bare), and through `rm` when cargo is missing or fails; the report SHALL count
  how many went through `cargo clean` (`slimmed.cargoCleaned`);
- after `removeAfterDays` (default 7, `--idle-days` or `TOPICS_WORKTREE_IDLE_DAYS`)
  SHALL remove it with `git worktree remove` (never `--force`, the branch stays)
  only when: no change and no untracked file; `origin/<branch>` is the same commit
  or HEAD is in main; no card in backlog / todo / in_progress / review uses it
  (through its row or its delivery branch; backlog and todo are queued, as in
  `worktree-gc.ts`); no process has a file open inside, asked again with a fresh
  lsof right before the removal; no ignored file
  of its own (`own-ignored-file.ts`). When one of these fails it SHALL be slimmed
  and kept, and the reason counted.

An ignored FOLDER (`git status` reports it whole, such as the Tauri sidecars in
`desktop-tauri/src-tauri/binaries`) SHALL NOT count as the worktree's own when
every file inside is regenerable by name or byte-identical to the same path in the
main checkout, sizes compared first and contents read in chunks without blocking the
server. A precious name inside, a link, a file that differs or exists only in the
worktree, a missing main checkout, or more than 500 files or 512 MiB compared SHALL
keep the folder (fail-closed).

A worktree with commits found nowhere else (not on origin, not in main, no merged
pull request with that tip) SHALL NOT be touched, not even slimmed, only reported.
A probe that does not answer (lsof, git, the card database) SHALL count as a
reason to keep; a HEAD git cannot resolve SHALL NOT be read as "in main", the
worktree SHALL be left alone. The round SHALL be switched off, touching nothing,
by `TOPICS_WORKTREE_IDLE_SWEEP=off` (or `0`, `false`, `no`) or by a file named
`disabled` in the report directory, and its report SHALL say why (`off`). Every round SHALL write what it freed and what it skipped, with
the reason, as counts, to `~/.topics/worktree-sweep/last.json` and
`history.jsonl` (`TOPICS_WORKTREE_SWEEP_DIR`).

#### Scenario: a synthetic tree of worktrees
- **GIVEN** worktrees idle 8 days: one clean and published, one with unpublished
  commits, one with an untracked file, one used by an active card, one with a
  process holding a file inside; and one idle 2 days with regenerable folders
- **WHEN** the round runs
- **THEN** only the clean published one SHALL be gone, the unpublished one SHALL
  be flagged and untouched, and the regenerable folders of the 2-day one SHALL be
  gone with the worktree still there

#### Scenario: an ignored folder that is a copy of the main checkout's
- **GIVEN** a worktree idle 8 days and published, whose only ignored path is
  `desktop-tauri/src-tauri/binaries`, a clone of the main checkout's
- **WHEN** the round runs
- **THEN** it SHALL be removed; with one more file in that folder that the main
  checkout does not have, or a `.env` inside, it SHALL stay

### Requirement: WORKTREE-STD-01 — La radice delle worktree e i suoi tetti sono impostazioni della macchina
**Intersects:** KANBAN-76

La radice in cui nascono le worktree SHALL risolversi, in quest'ordine, da env `TOPICS_WORKTREES_DIR`, dall'impostazione `app_settings.worktree_root`, dal default `<casa di Topics>/worktrees`; un valore vuoto a un passo SHALL cadere al successivo. L'impostazione SHALL essere un percorso assoluto fuori da `/tmp`: un valore relativo o in un'area temporanea SHALL essere rifiutato dalla rotta e ignorato dal risolutore. Cambiare la radice SHALL valere per le worktree nuove senza riavvio; quelle esistenti SHALL restare dove sono e una riga con percorso nella vecchia radice SHALL restare rimovibile da Topics. Il tetto di worktree per progetto (default 20), il pavimento di disco libero (default 12 GB, che sostituisce la costante del dispatcher), la modalità di `CARGO_TARGET_DIR` (`shared` | `per-worktree`, default `shared`), il permesso di pulire worktree fatte altrove (`off` | `merged`, default `off`) e i giorni dopo cui un ramo non unito è fermo (default 7) SHALL essere impostazioni, tutte vuote di default con il comportamento di prima.

#### Scenario: l'ordine di risoluzione
- **GIVEN** un'impostazione `worktree_root` valorizzata e l'env `TOPICS_WORKTREES_DIR` valorizzata
- **WHEN** si risolve la radice
- **THEN** SHALL vincere l'env; senza env SHALL vincere l'impostazione; con l'impostazione vuota SHALL vincere `<casa>/worktrees`

#### Scenario: un valore sbagliato non passa
- **GIVEN** la richiesta `PUT /api/app-settings` con `worktreeRoot: "/tmp/wt"` o `"wt"`
- **THEN** la risposta SHALL essere 400 sul campo `worktreeRoot` e il valore salvato SHALL restare quello di prima

#### Scenario: the folder can be chosen on Windows too
- **GIVEN** a server on Windows
- **WHEN** the person writes `D:\trees` or `~\trees`
- **THEN** the folder SHALL be stored; the home, a system folder, the root of a disk and a folder that holds a project SHALL be refused with their reason, whatever the case of the letters

### Requirement: WORKTREE-STD-02 — I checkout usa-e-getta stanno nella radice, sotto `_scratch`
**Intersects:** LAND-19, LAND-20

I checkout temporanei di land, realign, misura di integrazione e controlli dei nodi SHALL nascere in `{radice}/_scratch/{land|realign|integrazione|node-checks}/{id}` e NON SHALL usare la cartella temporanea di sistema. All'avvio del server, prima di qualunque lavoro, SHALL essere tolto ciò che il processo precedente ha lasciato in `land`, `realign`, `integrazione` e (col suo pool) `node-checks`, dal disco e da `git worktree list`; anche i controlli dei nodi lasciati nella vecchia cartella temporanea SHALL essere tolti una volta. Due server con case diverse NON SHALL spazzare i checkout l'uno dell'altro.

#### Scenario: ciò che il processo prima ha lasciato sparisce all'avvio
- **GIVEN** una worktree registrata in `{radice}/_scratch/land/<id>` lasciata da un processo ucciso
- **WHEN** parte la spazzata d'avvio
- **THEN** la cartella SHALL non esistere più e `git worktree list` SHALL non nominarla; una worktree sotto `{radice}/<progetto>/` SHALL restare intatta

### Requirement: WORKTREE-STD-03 — Il GC guarda la radice e le righe insieme, e non rimuove mai lavoro vivo
**Intersects:** WORKTREE-09, KANBAN-76

Il GC SHALL unire la lettura della radice (`{radice}/*/*`, esclusa `_scratch`), le righe del DB e `git worktree list --porcelain -z` dei progetti noti, e classificare ogni cartella: unita e pulita (reap), ferma da più dei giorni impostati (archive-then-free), orfana con `.git` (registrata e poi giudicata), fantasma senza `.git` e fuori da git (rimossa, età minima 24 ore), riga senza cartella, errori compresi (riga chiusa), fuori radice (solo inventario, rimozione solo su richiesta con anteprima). Il GC NON SHALL mai rimuovere una worktree lockata da altri, sporca, con commit non raggiungibili da un altro ref, con card attiva, né una cartella senza riga o una riga in errore più giovane di 24 ore, e SHALL scrivere `refs/topics/archive/<task>` (`wt-<id>` se la riga non ha task) prima di liberare o abbandonare un checkout e rimuovere solo con `git worktree remove` (il `rm` vale solo per i fantasmi: senza `.git`, non elencati da git, a due livelli sotto la radice, mai un link). `create` SHALL scrivere il marcatore `.git/worktrees/<id>/topics-owner` (mai `git config`) e prendere `git worktree lock --reason topics:<nome>`, che `delete` toglie prima di rimuovere; un lock con un'altra ragione NON SHALL mai essere tolto e `delete` lo rifiuta. Una riga che fallisce 3 passate di fila SHALL essere lasciata stare per 6 ore e poi riprovata (non più «fino al riavvio»: un nodo non si riavvia mai, e il 18/12 il PC teneva 28 worktree di card done con il disco sotto il pavimento); il worktree pulito di una card done o archiviata SHALL essere rimosso col suo lock `topics:`. Il GC SHALL girare 120 s dopo l'avvio, ogni 30 minuti e a ogni `create` oltre il tetto, e `POST /__daemon/worktree-gc?dryRun=1` SHALL elencare per cartella classe, azione e peso senza toccare niente.

#### Scenario: l'anteprima non cambia niente
- **GIVEN** una radice con una worktree unita, una sporca e una fantasma
- **WHEN** si chiama il GC con `dryRun=1`
- **THEN** la risposta SHALL dare classe e azione di ciascuna e il disco e il DB SHALL restare identici

#### Scenario: la barra del disco
- **GIVEN** la radice reale dopo un giro di GC
- **WHEN** gira `bun scripts/worktree-orphans.ts --check`
- **THEN** SHALL uscire 1 se resta un fantasma, un orfano non registrato o una riga senza cartella, o se la scansione supera 2 secondi

### Requirement: WORKTREE-STD-04 — I tetti per progetto e il target di Rust condiviso

Oltre il tetto di worktree per progetto il GC SHALL prima alleggerire (slim) le worktree in review o backlog non vive, poi rimuovere la più vecchia tra quelle ammesse. Con `cargo_target_mode = shared` l'ambiente dell'agente SHALL ricevere `CARGO_TARGET_DIR={radice}/_cache/cargo/{slug}`, uno per progetto, e insieme `RUSTC_WORKSPACE_WRAPPER` con un percorso proprio della copia di lavoro: cargo lo mette nell'impronta dei soli pezzi del progetto, così una prova SHALL girare sul codice della propria copia anche quando un'altra ha appena compilato nella stessa cartella, e le librerie esterne restano in comune. Con loro SHALL arrivare `CARGO_INCREMENTAL=0`: lo stato incrementale di ogni copia occupava più di metà della cartella. Lo SHALL ricevere ogni strada che lancia un comando di una sessione in una copia: la CLI, `run_command` e lo strumento `bash` del motore nativo, per una card e per una chat senza card. Se quel segno non si può scrivere, o su Windows dove serve un eseguibile vero, la copia SHALL compilare in una cartella sua: mai la cartella comune senza il segno. Con `per-worktree` NON SHALL ricevere nulla.

#### Scenario: oltre il tetto
- **GIVEN** un progetto con tetto 2 e tre worktree ammesse alla rimozione di età diverse
- **WHEN** gira il GC
- **THEN** SHALL restare in numero il tetto e SHALL essere stata rimossa la più vecchia, dopo lo slim delle ferme

#### Scenario: il target condiviso
- **GIVEN** `cargo_target_mode = shared`
- **WHEN** parte un agente su una worktree del progetto `p`
- **THEN** il suo ambiente SHALL avere `CARGO_TARGET_DIR` uguale a `{radice}/_cache/cargo/p`

#### Scenario: worktree fuori tabella
- **GIVEN** `cargo_target_mode = shared` e una worktree sotto la radice creata con `git worktree add`, senza riga in `worktrees`
- **WHEN** parte un agente con quella cartella come cwd
- **THEN** il suo ambiente SHALL avere lo stesso `CARGO_TARGET_DIR` del progetto, riconosciuto dalla git common dir; un `CARGO_TARGET_DIR`, un `RUSTC_WORKSPACE_WRAPPER` o un `CARGO_INCREMENTAL` già impostato dall'utente SHALL restare intatto

#### Scenario: due copie, una cartella di compilazione
- **GIVEN** due copie dello stesso crate con codice diverso, i file della seconda più vecchi della compilazione della prima
- **WHEN** la prova Rust gira nella prima e poi nella seconda
- **THEN** la seconda SHALL eseguire il proprio codice

La cartella `{radice}/_cache/cargo/{slug}` di ogni progetto SHALL avere un tetto, `TOPICS_CARGO_CACHE_MAX_GB` (8 di serie, 0 = nessun tetto): ogni copia ci mette i suoi pezzi del progetto e cargo non ne toglie mai. Sopra il tetto il giro del GC SHALL togliere i pezzi interi, prima quelli fermi da più tempo, finché non è sotto. Un pezzo usato nell'ultimo giorno SHALL andare solo se nessun `cargo` lavora in una copia, e dove una compilazione tiene il lucchetto di cargo non SHALL andare niente. È tutto rifatto da una compilazione: si cancella, non va nel Cestino. Nello stesso tetto SHALL contare anche ciò che cargo ha compilato dentro le copie del progetto, in una cartella `target` accanto a un `Cargo.toml`: oltre il tetto SHALL andare quelle ferme da un giorno, la più vecchia per prima, mai quella dove una compilazione tiene il lucchetto; ciò che cargo non ha fatto resta. In `list`, e con la pulizia spenta, NON SHALL togliere nulla.

#### Scenario: la cartella di compilazione oltre il tetto
- **GIVEN** la cartella comune di un progetto oltre il tetto, con pezzi fermi da due giorni e pezzi di oggi
- **WHEN** gira il GC mentre un `cargo` lavora in una copia
- **THEN** SHALL andare i pezzi fermi e restare quelli di oggi; nel giro dopo, senza nessun `cargo`, SHALL scendere sotto il tetto, e la copia SHALL compilare ancora

### Requirement: WORKTREE-STD-05 — Una worktree non è mai un progetto
**Intersects:** TOPIC-WT-02

`canonicalProjectFor(path)` SHALL fare `realpath` del percorso, leggere la common dir git e restituire l'id del progetto il cui `path` ha la stessa common dir; la dispatcher, l'adozione di una sessione, l'aggancio automatico e `POST /api/projects` SHALL usarla, così che un percorso di worktree (o un alias di cartella) NON SHALL più creare un progetto con la sua board. Una cartella sparita SHALL riconoscersi dal segmento `{radice}/{slug}/`.

L'interfaccia NON SHALL mostrare una worktree come progetto, da qualunque fonte arrivi il percorso (chat, pannelli aperti, fissati, terminali, file, browser): la riga SHALL stare sotto il progetto del repo, e le righe di chat, terminali e browser SHALL portare il nome della cartella. Un pannello di progetto aperto sulla worktree SHALL passare al progetto vero senza perdere le schede. Un progetto registrato senza chat SHALL reclamare le proprie worktree. Fa eccezione la worktree registrata come progetto a sé e non accorpata, o messa su `separa` (WORKTREE-STD-06): SHALL tenere la sua riga finché una persona non la accorpa.

#### Scenario: tre vie, lo stesso progetto
- **GIVEN** un progetto per un repo, una sua worktree, un link simbolico al repo e una worktree la cui cartella non esiste più
- **WHEN** si chiede il progetto canonico di ciascuno
- **THEN** SHALL tornare sempre l'id del progetto del repo

#### Scenario: la barra laterale non mostra worktree come progetti
- **GIVEN** un pannello aperto, un fissato e un browser fissato che puntano a worktree di un progetto, una delle quali cancellata dal disco
- **WHEN** si disegna la barra laterale
- **THEN** SHALL comparire solo il progetto del repo, e nessuna riga di progetto col nome della cartella

### Requirement: WORKTREE-STD-06 — I repo fratelli si accorpano o si separano, senza toccare le card
**Intersects:** KANBAN-107, TOPIC-09

`projects.parent_id` e `projects.merge_mode` (`accorpa` | `separa`, default `accorpa`) SHALL stare sul progetto figlio, con un interruttore nel menu del progetto e nelle sue impostazioni. La board del padre SHALL includere le card del padre e dei figli `accorpa`, ciascuna col figlio come etichetta; la sidebar SHALL mostrare i topic dei figli `accorpa` sotto il padre; `separa` SHALL lasciare tutto com'è. Nessuna riga di `tasks` e nessun `project_path` esistente SHALL cambiare; la migrazione SHALL assegnare `parent_id` ai progetti-worktree già presenti dalla common dir o dal segmento della radice.

#### Scenario: accorpa e separa
- **GIVEN** un progetto padre con 3 card e un figlio con 9, entrambi su `accorpa`
- **WHEN** si guarda la board del padre, poi si imposta il figlio su `separa`
- **THEN** la board SHALL mostrare 12 card con l'etichetta del figlio su 9, poi 3; la tabella `tasks` SHALL risultare identica byte per byte

### Requirement: WORKTREE-STD-07 — Le worktree fuori radice si adottano o si spostano con anteprima

«Adotta» SHALL creare una riga `mode: "reuse"` così che il GC la veda. «Sposta» SHALL usare `git worktree move` e `repair` e SHALL rifiutare una worktree sporca, con sottomoduli o con sessione viva, dando prima un'anteprima di cosa farebbe. Dopo lo spostamento `git worktree list` SHALL combaciare con la riga. La UI SHALL contare le worktree esistenti fuori radice («fuori radice: N»).

#### Scenario: lo spostamento rifiutato
- **GIVEN** una worktree fuori radice con un file modificato
- **WHEN** si chiede di spostarla
- **THEN** SHALL rispondere col motivo e restare dov'è; pulita e senza sessione viva SHALL spostarsi e la riga SHALL indicare il nuovo percorso

### Requirement: WORKTREE-STD-08 — Una porta di registrazione per i worktree fatti da altri, aperta solo dal token degli hook

`POST /api/worktrees/register` (`{path, creator, session?, branch?, name?}`) SHALL registrare un worktree creato da un altro strumento ed SHALL essere idempotente sul percorso: la seconda chiamata SHALL restituire la stessa riga senza crearne un'altra. Un repository che nessun progetto conosce SHALL avere risposta 202 `{class:"inventory"}` e NON SHALL scrivere niente, né nel DB né nel `.git` di quel repository. Dentro la radice SHALL nascere una riga `ready` con `source` = creatore e `session_ref`, e il marcatore v2 SHALL essere scritto o completato; fuori dalla radice SHALL nascere una riga `reuse` e NON SHALL essere scritto alcun marcatore. Un checkout principale, un percorso relativo o un creatore `topics` o sconosciuto SHALL essere rifiutati con 400. `GET /api/worktrees/placement?repo=` SHALL restituire `{root, slug, projectId}` applicando l'impostazione della radice; Il ramo registrato SHALL essere quello che il checkout ha in HEAD, mai quello del corpo; la riga SHALL essere `branch` (il GC può cancellare il ramo) solo dentro la radice e solo per il ramo nato col checkout (`worktree-<nome della cartella>` o `topics/*`), `reuse` per ogni altro ramo. Due registrazioni simultanee dello stesso percorso SHALL dare una riga sola. Una riga scritta per un altro creatore NON SHALL essere toccata dal GC (spazzata e tetto) per 24 ore dalla registrazione. `POST /api/worktrees/unregister` SHALL dimenticare la riga di una cartella che non c'è più, SHALL rifiutare con 409 una cartella ancora presente e una riga fatta da Topics. Le tre rotte SHALL richiedere il token degli hook (`claude-hooks/hook-token`) e una richiesta indirizzata a questa macchina; una credenziale delegata di nodo o un ospite SHALL essere rifiutati con 403 anche col token giusto, e senza token o con un token sbagliato la risposta SHALL essere 401, sempre prima di qualunque effetto. La tabella `worktrees` SHALL avere `source TEXT NOT NULL DEFAULT 'topics'` e `session_ref TEXT`; le righe esistenti SHALL leggersi `topics`. Adottare una sessione avviata in un worktree sotto la radice SHALL riuscire se quel percorso ha una riga o un marcatore, e SHALL restare rifiutato per una cartella che non ha né l'una né l'altro.

#### Scenario: chi può aprire la porta
- **GIVEN** una richiesta di registrazione valida
- **WHEN** arriva senza token, con un token sbagliato, da una credenziale delegata, da un ospite o indirizzata a un altro host
- **THEN** la risposta SHALL essere 401 o 403 e nessuna riga né marcatore SHALL essere scritto; col token degli hook da questa macchina SHALL nascere la riga, una volta sola

#### Scenario: un repository ignoto
- **GIVEN** un worktree di un repository che nessun progetto conosce
- **WHEN** si chiede di registrarlo
- **THEN** la risposta SHALL essere 202 `inventory` e il DB e la cartella amministrativa del worktree SHALL restare identici

### Requirement: WORKTREE-STD-09 — Marcatore v2, lock per creatore e i due archivi

Il marcatore `topics-owner` SHALL accettare i campi opzionali `creator`, `session {id, transcript?}` e `machine`; un marcatore v1 SHALL continuare a leggersi e un creatore ignoto SHALL leggersi `adopted`. Il motivo di un lock SHALL nominare chi l'ha preso (`<creatore>:<etichetta>`) e solo i prefissi registrati (`topics:`, `claude-code:`) SHALL avere una regola: un lock con un prefisso che nessuno ha registrato NON SHALL mai essere tolto. Un lock `claude-code:<sessione>` SHALL essere tolto solo se il marcatore dice `creator: claude-code` con la stessa sessione, il transcript non cambia da `worktree_abandon_days`, l'albero è pulito, ogni commit è su un remote e il worktree ha più di 24 ore; un fatto che non si legge vale no. Una cartella senza riga sotto la radice con un marcatore v2 di un progetto noto SHALL essere registrata subito, senza aspettare 24 ore. Quando decide se un commit è già archiviato il GC SHALL leggere entrambi gli spazi, `refs/topics/archive/*` e i tag `archive/wt-*`.

#### Scenario: il lock di una sessione finita
- **GIVEN** due worktree con lock `claude-code:`, uno con transcript fermo da 10 giorni e uno vivo, entrambi puliti e pushati
- **WHEN** il GC applica la regola
- **THEN** SHALL togliere il lock del primo e lasciare quello del secondo; un lock `codex:` SHALL restare in ogni caso

### Requirement: WORKTREE-STD-10 — Le regole di percorso valgono anche su Windows

Il confronto fra una cartella e i cwd vivi (terminali, sottoagenti, processi avviati da Topics) SHALL usare `isInsideDir` con le regole della piattaforma, mai un separatore `/` aggiunto a mano. `canonicalPath` SHALL usare il realpath nativo su Windows e il confronto fra percorsi SHALL ignorare le maiuscole lì, così due grafie dello stesso percorso SHALL portare alla stessa riga. `POST /api/worktrees/relocate` SHALL accettare un percorso assoluto di Windows (`C:\…`) e rifiutare quello relativo al disco (`C:repo`). Ogni `git worktree add` su Windows SHALL portare `-c core.longpaths=true`. Su Windows un `EBUSY` o `EPERM` nella rimozione SHALL valere «vivo»: la riga resta, il giro dopo riprova, nessun secondo `--force` né `rm`. Ogni regola SHALL ricevere la piattaforma come parametro, così che sia provata su qualunque macchina.

#### Scenario: un cwd di Windows sotto la cartella
- **GIVEN** un terminale vivo con cwd `C:\…\worktrees\repo\x\packages\a`
- **WHEN** il GC chiede se qualcuno è dentro `C:\…\worktrees\repo\x` con piattaforma `win32`
- **THEN** la risposta SHALL essere sì

### Requirement: WORKTREE-STD-11 — Il nodo riferisce, il primario decide la policy, il nodo esegue
**Intersects:** MACHINE-02

Ogni server Topics SHALL restare l'unico che scrive la propria tabella `worktrees` e tocca il proprio disco; il primario SHALL tenere solo un riepilogo per macchina in `machines.worktree_summary` (`{supported, summary:{root, count, bytes, rootFreeGb, foreign, ghosts, orphans, scanMs, at}}`), scritto dal giro di heartbeat e solo quando cambia. `GET /api/version` SHALL dichiarare `worktreeStandard: 1`; un nodo che non lo dichiara SHALL essere registrato come vecchio e saltato senza chiamarlo e senza errore, e la UI SHALL dirlo. Sul nodo: `GET /api/nodes/worktrees[?list=1]` SHALL rispondere subito con l'ultima misura (nulla finché non c'è la prima; una misura scaduta ne avvia una nuova in background, una alla volta); `PUT /api/nodes/worktree-policy` (`root`, `maxPerProject`, `diskFloorGb`, `gcForeign`, `abandonDays`, `cargoTargetMode`, `dryRun?`) SHALL scrivere nelle impostazioni del nodo con le stesse regole di `PUT /api/app-settings`, e una policy fuori schema (chiave ignota, tipo sbagliato, valore rifiutato, corpo vuoto o non oggetto) SHALL dare 400 senza scrivere niente; `POST /api/nodes/worktrees/gc` SHALL lanciare la passata del nodo e rispondere entro 5 secondi: col risultato se la passata è finita, altrimenti 202 `started` mentre la passata continua in background; dal primario `worktreeGc` SHALL usare il timeout lungo di consegna, così una passata lenta NON SHALL mai risultare «unreachable»; con `dryRun=1` SHALL restituire l'anteprima senza scrivere niente. Nessuna rotta SHALL rimuovere un percorso ricevuto dal chiamante: l'unica rimozione è la passata del GC del nodo col suo contratto di sicurezza. Le tre rotte SHALL accettare solo la credenziale del primario che tiene il canale del nodo o il proprietario della macchina; una credenziale delegata SHALL essere rifiutata con 403 prima di qualunque effetto, anche col ruolo di proprietario, e così un ospite. Sul primario `GET /api/machines/worktrees` SHALL dare una riga per macchina (questa per prima, misurata qui) e `PUT /api/machines/:id/worktree-policy` / `POST /api/machines/:id/worktree-gc` SHALL controllare la forma della policy prima di chiamare il nodo e inoltrare con la credenziale del nodo, mai con una delegata. Impostazioni > Worktree SHALL mostrare per ogni macchina worktree, GB, spazio libero sotto la radice e «fuori radice».

#### Scenario: chi può chiedere
- **GIVEN** le tre rotte del nodo
- **WHEN** arriva una credenziale delegata (anche con ruolo di proprietario), un ospite o un nodo che non tiene il canale
- **THEN** la risposta SHALL essere 403 e nessuna misura, policy o passata SHALL partire

#### Scenario: anteprima e fuori schema
- **GIVEN** una policy con `dryRun: true`, una con una chiave ignota e una con `root: "/tmp/wt"`
- **WHEN** il primario le manda al nodo
- **THEN** la prima SHALL rispondere prima/dopo senza scrivere, le altre due SHALL dare 400 e le impostazioni del nodo SHALL restare identiche

#### Scenario: un nodo vecchio
- **GIVEN** un nodo la cui `/api/version` non dichiara `worktreeStandard`
- **WHEN** gira l'heartbeat o si chiede una policy o una passata
- **THEN** il nodo SHALL non ricevere nessuna chiamata di worktree, la riga SHALL dire «nodo vecchio» e la risposta SHALL essere 200 `skipped`

### Requirement: WORKTREE-STD-13 — L'hook WorktreeCreate / WorktreeRemove di Claude Code mette i worktree nella radice
**Intersects:** CCS-06

`scripts/claude-hooks/worktree-hook.sh create` SHALL leggere dal payload di Claude Code `name`, `cwd`, `session_id` e `transcript_path`, creare il worktree in `{radice}/{slug}/{nome}` (radice e slug da `GET /api/worktrees/placement`, oppure `TOPICS_WORKTREES_DIR` o `{TOPICS_HOME}/worktrees` e il nome della cartella del repository quando il server non risponde) sul ramo `worktree-<nome>` da `origin/HEAD` (dopo un fetch di al più 5 secondi; `HEAD` senza remote), copiare i file di `.worktreeinclude` che sono anche ignorati da git, scrivere il marcatore v2 con `creator: claude-code`, sessione, transcript e macchina, prendere il lock `claude-code:<sessione>`, registrarlo con `POST /api/worktrees/register` e stampare il percorso come ultima riga dello stdout, tutto il resto su stderr. Un nome SHALL essere ridotto alla regola `^[a-z][a-z0-9-]{0,63}$` (`Feature/X+Y` → `feature-x-y`); una cartella altrui con lo stesso nome SHALL far scegliere `-2`; la stessa richiesta ripetuta SHALL ristampare lo stesso percorso senza un secondo worktree. Con Topics spento il worktree SHALL nascere lo stesso; con la radice non scrivibile SHALL nascere in `<repo>/.claude/worktrees/<nome>`. `remove` SHALL scrivere prima il tag `archive/wt-<nome>` sull'HEAD (con un albero sporco, su un commit figlio dell'HEAD che contiene le modifiche e i file non tracciati) e, se non si rilegge uguale, NON SHALL rimuovere niente; poi SHALL togliere cartella e ramo `worktree-<nome>` (solo se punta ancora all'HEAD archiviato) e chiamare `unregister`. Su un checkout principale o su un lock con un prefisso diverso da `claude-code:` SHALL uscire 1 senza toccare niente. Ogni percorso mandato al server SHALL essere nella forma nativa dell'host (`cygpath -m` su Git for Windows) e il token NON SHALL comparire negli argomenti di un processo. Le sessioni Claude che Topics avvia (chat, board, terminali) SHALL portare la coppia di hook nel loro unico `--settings`, sincrona, con timeout 120 e 60 secondi, salvo `claude_worktree_hooks = off` (default `topics`); `install-claude-hooks.ts install --worktrees` SHALL aggiungerla una volta sola al `settings.json` globale e `uninstall` SHALL toglierla.

#### Scenario: Topics spento
- **GIVEN** un repository e `TOPICS_HOME` temporanei, nessun server
- **WHEN** Claude Code chiama l'hook con `name: "Feature/X+Y"`
- **THEN** l'ultima riga dello stdout SHALL essere `{TOPICS_HOME}/worktrees/{slug}/feature-x-y`, il marcatore SHALL dire `creator: claude-code` e `git worktree list` SHALL mostrarlo con il lock `claude-code:<sessione>`

#### Scenario: rimozione
- **GIVEN** quel worktree
- **WHEN** Claude Code chiama `remove`
- **THEN** il tag `archive/wt-feature-x-y` SHALL puntare al suo HEAD e cartella e ramo SHALL essere spariti; sul checkout principale o su un lock `codex:` l'uscita SHALL essere 1 e la cartella SHALL restare

### Requirement: WORKTREE-STD-14 — Una porta per ogni altro strumento: `topics-worktree` e l'hook git `post-checkout`

`scripts/topics-worktree` SHALL usare la stessa libreria dell'hook: `add <percorso del repo|progetto> [nome]` SHALL creare `{radice}/{slug}/{nome}` col marcatore v2 del creatore dato da `TOPICS_WORKTREE_CREATOR` (default `adopted`) e senza lock, `register <percorso>` SHALL registrare un worktree esistente, `list` SHALL elencare i worktree sotto la radice col loro creatore. Un progetto per nome SHALL richiedere il server (`GET /api/worktrees/placement?project=` restituisce anche `repo`), un percorso no. L'hook git opzionale `scripts/git-hooks/post-checkout-register` SHALL registrare il nuovo worktree di un `git worktree add` nudo (HEAD precedente tutto zeri, `.git` file), SHALL ignorare ogni altro checkout e il clone, SHALL saltare i worktree che l'hook di Claude Code crea da sé (`TOPICS_WORKTREE_REGISTER=skip`) e SHALL uscire 0 in ogni caso, anche senza server: non SHALL mai bloccare git.

#### Scenario: un `git worktree add` a mano
- **GIVEN** `core.hooksPath` con `post-checkout-register` e un server Topics
- **WHEN** si fa `git worktree add -b x <cartella>`
- **THEN** il server SHALL ricevere una sola registrazione con quel percorso; senza server git SHALL uscire 0 e la cartella SHALL esserci

### Requirement: WORKTREE-STD-15 — Il GC sposta solo ciò che Topics ha fatto, e mai in modo irreversibile

Una cartella senza riga SHALL essere spostata dal GC solo con una prova che l'ha fatta Topics: il marcatore `{radice}/.topics-owned/{slug}/{nome}` scritto da `create` prima di `git worktree add` (o da una riga di Topics in quella radice). Tutto il resto SHALL essere solo inventario (`foreign`/`ghost` con azione `inventory`), visibile nell'anteprima; anche un checkout con `.git` dentro la radice SHALL essere registrato solo col marcatore (nella radice o nella cartella di amministrazione della worktree), altrimenti resta inventario. Dall'anteprima una persona SHALL poter mettere in quarantena a mano un avanzo senza marcatore (stessi controlli tranne il marcatore) e ripristinare una cartella in quarantena, che torna senza marcatore. Un `{radice}/{slug}` che ha un `.git` o che è il percorso di un progetto noto NON SHALL essere letto come cartella di worktree; una cartella il cui genitore ha un `.git` NON SHALL essere spostata; un `lstat` che fallisce per un motivo diverso da ENOENT SHALL valere «tieni». Un fantasma SHALL andare in `{radice}/.quarantine/{giorno}-{ms}/{slug}/{nome}` (rinomina, contenuto intatto) e SHALL essere cancellato `worktree_quarantine_days` (default 7) dopo il momento dello spostamento, non dalla mezzanotte del giorno; anteprima e `--check` SHALL mostrare cosa c'è in quarantena e da dove viene. La radice SHALL essere decisa dal server: `PUT /api/app-settings` SHALL rifiutare con un codice la home, `/`, un antenato della home, una cartella di sistema o temporanea, una cartella dentro un progetto o che contiene un progetto, e una cartella non vuota senza la sentinella `{radice}/.topics-worktree-root`; il modulo SHALL mostrarne il motivo. Le radici SHALL venire dal cablaggio del server (corrente, predefinita, passate provate dalle righe e dalla sentinella): il GC NON SHALL aggiungerne una sua. `headStatusOfCheckout` SHALL usare lo stato del ramo salvato nella riga solo se l'HEAD è ancora su quel ramo (altrimenti chiede se l'HEAD è su main), e SHALL dire `unmerged` quando git fallisce, va in timeout o non riconosce il repository (registrazione persa), `merged` solo su un HEAD non nato; una worktree con la registrazione persa SHALL essere solo inventario. Rimuovere a mano una worktree con HEAD staccato e commit non su main SHALL essere rifiutato (`unmerged-commits`). Sweep, passata foreign, tetto e spostamento a mano SHALL chiedere la stessa domanda «c'è qualcuno dentro»: cwd vive, processi di Topics, chat a metà turno legata alla riga, sessioni esterne (`externalSessions.activeInside`, che a differenza di `activeAt` vede anche le sessioni da terminale dentro la radice). Un progetto figlio senza impostazioni proprie SHALL ereditare dal padre solo quelle di visualizzazione, mai dispatch, merge o deploy.

#### Scenario: dati dell'utente sotto la radice
- **GIVEN** una radice con `Documents/…`, `Projects/app/src` e un checkout completo a livello di slug, tutti vecchi di 30 giorni
- **WHEN** gira il GC
- **THEN** ogni cartella SHALL restare dov'è e l'anteprima SHALL elencarle come inventario

#### Scenario: il fantasma di Topics
- **GIVEN** una cartella con il marcatore di Topics, senza `.git`, vecchia di 3 giorni
- **WHEN** gira il GC, e di nuovo dopo i giorni di quarantena
- **THEN** SHALL essere spostata in quarantena intatta e poi cancellata

### Requirement: WORKTREE-STD-16 — Ogni porta fra macchine e strumenti lascia la prova di Topics, e niente si cancella senza

Ogni cartella che nasce dentro la radice da una porta che non è il `create` di Topics SHALL ricevere la stessa prova che il GC chiede (WORKTREE-STD-15): la voce `{radice}/.topics-owned/{slug}/{nome}` e la sentinella della radice. L'hook WorktreeCreate di Claude Code e `topics-worktree add` SHALL scriverla prima di `git worktree add` (e toglierla se l'add fallisce senza lasciare la cartella), anche con Topics spento; la ricaduta `<repo>/.claude/worktrees` NON SHALL riceverla. La porta di registrazione SHALL scriverla per un worktree dentro la radice, accanto al marcatore v2, e `unregister` SHALL toglierla con la riga; fuori dalla radice NON SHALL scrivere niente. `topics-worktree register` e l'hook `post-checkout-register` SHALL scrivere voce e marcatore v2 (se manca) per un worktree dentro la radice anche quando il server non risponde, e niente fuori. L'hook WorktreeRemove NON SHALL rimuovere un worktree che non porta né il marcatore `topics-owner` nella cartella di amministrazione né la voce della radice (uscita 1, cartella e file ignorati intatti), e dopo la rimozione SHALL togliere la voce. Sul nodo, la radice mandata dal primario SHALL essere giudicata con le regole del nodo (la sua home, il suo disco, la sua sentinella, i suoi progetti) e il rifiuto SHALL tornare al primario col suo codice; `POST /api/nodes/worktrees/gc` SHALL far girare solo la passata del nodo, senza passarle niente del corpo della richiesta.

#### Scenario: un worktree fatto a mano nella radice
- **GIVEN** un `git worktree add` senza hook dentro `{radice}/{slug}/`, senza lock né marcatore, con un `.env` ignorato
- **WHEN** Claude Code chiama `remove` su quel percorso
- **THEN** l'uscita SHALL essere 1 e la cartella col suo `.env` SHALL restare; un worktree nato dall'hook SHALL invece essere rimosso e la sua voce SHALL sparire

#### Scenario: la radice di un nodo
- **GIVEN** un nodo con la home `/data/home`
- **WHEN** il primario gli manda come radice `/data/home`, `/data`, la sua cartella temporanea o `/data/home/Documents` non vuota senza sentinella
- **THEN** la risposta SHALL essere 400 col codice del rifiuto e le impostazioni del nodo SHALL restare identiche

### Requirement: WORKTREE-20 — A worktree goes once the session that owned it cannot be resumed

A session that owned a worktree of its own and is over FOR GOOD hands it back without
waiting for the idle days of WORKTREE-19, and the branch stays. Over for good means a
sub-agent stopped, lost or retired for longer than its 24-hour resume window, or a chat
with its own worktree explicitly archived by a person. All three sub-agent states
can be resumed by `send_to_agent` until then, so a sibling in any of them for less
than 24 hours protects the worktree. NOT the end of a turn: a native sub-agent is retired
and its chat archived after every turn. The server runs a round every 30 minutes (never
one per turn end), with no synchronous git or lsof in its process, over the folders that
still exist inside the worktree root, and it writes one log line per round.

It reuses the checks of WORKTREE-19 with the clocks off: HEAD unreadable means keep,
no change to tracked files, no untracked file, no commit that is on neither origin nor
main, no ignored file of its own, no card in backlog, todo, in_progress or review, and
lsof asked LAST, right before the removal; an lsof killed by a signal or ended with a
bad code means "unknown", so keep. It also keeps: a folder outside the worktree root, a
`reuse` row, an unregistered folder, the main checkout, any worktree a live session
owns BY PREFIX (a running or still-resumable sub-agent, or an unarchived chat, whose
cwd or project folder is inside it), and worktrees of chats with an active turn.
Once every check has passed, the processes with a working directory inside are stopped (SIGTERM,
then SIGKILL), those outside it are not touched, and the last lsof still decides. The
session reap can lift a Topics lock and restores it if removal fails. Other locks stay.

The nightly round (the idle sweep of WORKTREE-19) lifts a Topics lock too, through these
same checks, with three differences: it waits the idle days of WORKTREE-19, it never stops
a process (one inside keeps the worktree), and after that wait a chat bound to the worktree
lets go whoever archived it, since reopening it restores the checkout. An open chat, a live
or still-resumable sub-agent and every check above still keep the folder and its lock. After removal, rows without a bound chat
are deleted. A bound chat keeps its row and the Git reference needed for reopening.
`TOPICS_WORKTREE_IDLE_SWEEP=off` stops it too.

When an archived sub-agent is reopened and its checkout was removed, the system SHALL bring the checkout back
before it takes the turn that sub-agents share. A restore waits for whoever is building a worktree of the same
project, which can take minutes, and no other sub-agent's turn, result or card SHALL wait with it.

#### Scenario: A message to an archived child while the restore is slow
- **WHEN** a person or the parent writes to an archived sub-agent and its checkout takes long to come back
- **THEN** the turns of the other sub-agents SHALL go on meanwhile

#### Scenario: A clean, published worktree of a stopped sub-agent is removed
- **WHEN** a sub-agent working in a clean worktree already on origin or main is stopped and the round runs
- **THEN** the worktree SHALL be gone, its branch SHALL remain and its row SHALL be deleted

#### Scenario: The end of a turn does not remove it
- **WHEN** a sub-agent is retired and its chat archived at the end of a turn
- **THEN** the worktree SHALL stay

#### Scenario: Unsaved changes, a local-only commit, a live process or a live owner keep it
- **WHEN** the worktree has an unsaved change, a commit only it holds, a process with a file open inside, or a live session whose folder is inside it
- **THEN** the worktree SHALL stay and the reason SHALL be logged

#### Scenario: Stopped and lost wait the window out
- **WHEN** a sub-agent is stopped or lost less than 24 hours ago, or a sibling is
- **THEN** the worktree SHALL stay; at 25 hours it SHALL go

#### Scenario: The nightly round removes a finished worktree that Topics had locked
- **WHEN** a worktree locked `topics:` has been idle more than 7 days and passes every check, its chat archived
- **THEN** the round SHALL remove it, keep the branch and keep what reopening the chat needs

#### Scenario: The nightly round leaves a locked worktree that is still wanted
- **WHEN** a worktree locked `topics:` has an open card, a process inside, unsaved work or an open chat
- **THEN** the folder and its lock SHALL stay

#### Scenario: An open chat protects its worktree through the last probe
- **WHEN** a chat bound to the worktree is open or reopens during the final process probe
- **THEN** the worktree and its row SHALL stay

#### Scenario: A user-archived chat gives up its checkout and resumes on the same ref
- **GIVEN** a user archives a chat with a clean, published checkout of its own
- **WHEN** the round runs and that chat is later reopened individually or in bulk
- **THEN** the checkout SHALL disappear between those operations, keep its binding, and be restored at the same path on its original Git ref before the chat reopens
- **AND** if the checkout cannot be restored, the reopen SHALL report the failure and the chat SHALL stay archived

#### Scenario: The session reap respects lock ownership
- **WHEN** the checkout passes the removal checks and is locked by Topics
- **THEN** the round SHALL lift that lock for removal and restore it if the final probe or Git refuses
- **AND** an unrelated lock SHALL stay in place

#### Scenario: Processes inside are stopped first
- **WHEN** the worktree passed every check and a process has its working directory inside
- **THEN** that process SHALL be stopped before the removal, and a process outside SHALL stay alive

### Requirement: WORKTREE-FULL-DISK-01 - A full disk offers the way to the removed folders

When the disk floor holds the queue and the admission carries what Topics' own Trash takes
(`removedFoldersGB`, KANBAN-FULL-DISK-01), the popover of the load gauge and the board settings SHALL each show
one button with that size, written as the Settings section writes sizes, that opens Settings on «Removed folders»
(`agents/removedFolders`); the popover or the board settings it was pressed in SHALL close. The board settings SHALL show it once, whichever sentence wins there. Without the
number, or held by anything else, there SHALL be no button.

#### Scenario: a full disk with removed folders
- **GIVEN** a queue held by the disk floor and 4.2 GB in Topics' own Trash
- **WHEN** the person presses the button in the gauge popover or in the board settings
- **THEN** Settings SHALL open on «Removed folders»

#### Scenario: a full disk with nothing removed
- **THEN** there SHALL be no button

> Tests: `client/src/components/Board/dispatchLoad.test.ts`; `tests/e2e/board-dispatch-load-gauge.spec.ts`.
