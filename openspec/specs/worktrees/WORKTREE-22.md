### Requirement: WORKTREE-22 — A closed card takes its folders with it

Every card SHALL have an evidence folder of its own, named to the agent in the kickoff of a card that runs on
this machine and again in every message that resumes it. Whatever asks the agent for a file (a preview, an attachment, a
picture of a question) SHALL name that folder and not the media folder alone, where nobody takes files away. When a card becomes `done` or is archived the system SHALL remove, within a minute and without
any timed job, the checkouts the card worked in and its evidence folder, through the Trash and never by a
plain deletion. The branch SHALL stay. A checkout SHALL stay whole when its work is not on the remote, merged locally
or not, when it holds an unsaved change or a file only it has, when a process is inside it, or when it
contains another checkout registered in git. An evidence folder SHALL stay while a checkout of the card
stays. The evidence folder SHALL also stay while cleanup is set to list only, or while it contains a checkout
registered in git, and its removal SHALL be written to the removal register like a checkout's. Right before a
folder goes, also after waiting in a queue, the system SHALL ask again that the card is still closed, that no
agent turn runs and that the checkout is still saved. A question about the running turn that gets no answer SHALL NOT be written on the card as a running turn: the system SHALL ask again later, and after the last try say that no answer came. The same questions SHALL be asked before the project's archive script runs, so that a folder that stays does not run it again. A folder that stays SHALL be named on the card with the reason. Files the card's thread or fields
point at, and prompt or text files, SHALL be copied to the card's attachments before the evidence folder
leaves, and the references rewritten.

#### Scenario: Published work leaves nothing behind
- **WHEN** a card whose checkout is fully on the remote becomes done or is archived
- **THEN** the checkout and the evidence folder SHALL be gone within a minute, the branch SHALL stay
- **AND** every attachment of the card SHALL still open

#### Scenario: A doubt keeps the folders
- **WHEN** the checkout has an unsaved file, a live process, a registered checkout inside, or a commit merged locally and never published
- **THEN** checkout and evidence folder SHALL stay intact and the card SHALL say why

#### Scenario: A card taken back while the removal waits keeps its checkout
- **WHEN** the card is reopened, a turn starts or a commit is made while the removal waits in the queue
- **THEN** the checkout SHALL stay

#### Scenario: The evidence folder passes the same checks
- **WHEN** cleanup is set to list only, or the evidence folder contains a checkout registered in git
- **THEN** the evidence folder SHALL stay intact and the card SHALL say why

#### Scenario: Reopening brings the checkout back
- **WHEN** a card whose checkout was removed is reopened and dispatched again
- **THEN** a new checkout SHALL be created on the card's own branch

#### Scenario: Git still remembers a folder that is gone
- **WHEN** a card is dispatched again and git still ties its branch to a folder that no longer exists, under no lock or one Topics may lift
- **THEN** the system SHALL make git forget that folder and create the new checkout on the card's own branch

#### Scenario: The branch cannot be reopened
- **WHEN** the card's branch exists and the checkout on it cannot be created
- **THEN** the attempt SHALL start from the base branch and the card SHALL say so, naming the branch

#### Scenario: The dispatcher does not answer
- **WHEN** the question whether the card has a turn running gets no answer
- **THEN** the folders SHALL stay, the system SHALL ask again later without using up an attempt, and SHALL NOT say that a turn is running

#### Scenario: A folder held before its archive script
- **WHEN** a reason to keep the folder appears before the archive script starts
- **THEN** the script SHALL NOT run

#### Scenario: Origin was born again with a history of its own
- **WHEN** a card with a previous branch starts again and the local base and origin's share no commit
- **THEN** the resume checks, "already on main" and the merge of the base into the branch SHALL use the local base, and an origin that cannot be fetched SHALL NOT block the resume
- **AND** with a shared history origin's base stays the judge, and a check that fails SHALL say what git said
