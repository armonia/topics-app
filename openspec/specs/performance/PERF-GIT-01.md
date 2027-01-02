### Requirement: PERF-GIT-01 — Git is not asked again what cannot have changed

A round that judges many commits, folders or branches SHALL NOT start git again for
an answer it already has:

- which branch is the main of a repository, and whether it is published, is asked
  again only when the settings of git or `origin/HEAD` change, and every minute;
- whether a commit is in the history of main is kept with the commit main was at.
  While main stands it is not asked again. When main moves, one question for all
  says whether the new main comes from the old one, and then every yes stands; a no
  is asked again. A main rewritten without the commit SHALL take the yes back;
- which branches merged a card, instead of being born from it, SHALL be read for
  all of them with one command, not one for each branch.

These answers decide whether a work has landed and whether a folder may go. An error
of git SHALL NOT become a yes and SHALL NOT be kept. Where the files of the repository
are not understood, git is asked every time.

On 2/1/2027 the server started up to 28 processes of git a second on the Mac: in 50
seconds 888 of 1,241 read, one by one and for each card, the other branches of a
repository that has 5,867.

#### Scenario: many commits against one main
- **GIVEN** a round over thirty commits of a repository
- **THEN** which main it is costs four questions in all, and each commit one
- **AND** the same round again, with main where it was, costs none

#### Scenario: main takes new commits
- **GIVEN** commits found in main and others found out of it
- **WHEN** main moves forward
- **THEN** those out of it are asked again, and those in it cost one question together

#### Scenario: git fails
- **GIVEN** a commit git cannot answer about
- **THEN** the answer is "cannot tell", and the next time git is asked again
