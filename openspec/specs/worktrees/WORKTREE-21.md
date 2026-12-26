### Requirement: WORKTREE-21 — A closed card takes its folders with it

Every card SHALL have an evidence folder of its own, named to the agent in the kickoff of a card that runs on
this machine. When a card becomes `done` or is archived the system SHALL remove, within a minute and without
any timed job, the checkouts the card worked in and its evidence folder, through the Trash and never by a
plain deletion. The branch SHALL stay. A checkout SHALL stay whole when its work is neither merged nor on the
remote, when it holds an unsaved change or a file only it has, when a process is inside it, or when it
contains another checkout registered in git. An evidence folder SHALL stay while a checkout of the card
stays. A folder that stays SHALL be named on the card with the reason. Files the card's thread or fields
point at, and prompt or text files, SHALL be copied to the card's attachments before the evidence folder
leaves, and the references rewritten. The `task-close` lifecycle hook SHALL run before the removal, and a
non-zero exit SHALL keep the folders.

#### Scenario: Merged or published work leaves nothing behind
- **WHEN** a card whose checkout is merged, or fully on the remote, becomes done or is archived
- **THEN** the checkout and the evidence folder SHALL be gone within a minute, the branch SHALL stay
- **AND** every attachment of the card SHALL still open

#### Scenario: A doubt keeps the folders
- **WHEN** the checkout has an unsaved file, a live process or a registered checkout inside, or a `task-close` hook refuses
- **THEN** checkout and evidence folder SHALL stay intact and the card SHALL say why

#### Scenario: Reopening brings the checkout back
- **WHEN** a card whose checkout was removed is reopened and dispatched again
- **THEN** a new checkout SHALL be created on the card's own branch
