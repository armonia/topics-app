### Requirement: PERF-GIT-02 — A closed card with nothing to measure is not asked about at every round

The round that fills in the commit and the numbers of a delivery SHALL NOT ask git
again about a closed card it found nothing for, until the branch of the card moves or
a day has passed. What it found nothing for SHALL outlive a restart of the server.
A card in review SHALL be asked about at every round.

In one round, the branches of a repository SHALL be listed once, and which branch is
its main SHALL be asked once, whatever the number of its cards. When git does not
answer about a card, that card SHALL be asked about again.

On 2/1/2027 the board held 4,378 closed cards with no commit or no numbers, 3,757 of
them still for more than a week: each round, every 31 minutes, asked git again about
all those that named a branch.

#### Scenario: a card closed without code
- **GIVEN** a closed card whose branch has no commit of its own
- **WHEN** the round comes back and the branch has not moved
- **THEN** git is not asked about the card

#### Scenario: late work
- **GIVEN** that same card, and a commit made on its branch afterwards
- **WHEN** the round comes back
- **THEN** the commit is recorded as the delivery
