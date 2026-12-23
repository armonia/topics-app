### Requirement: PERSON-SIG-10 - The folders agents may delete are the person's, and each entry is judged

A `PUT /api/app-settings` that adds a folder to `agentDeletableFolders` SHALL answer 403 without the person's signature and leave the value as it was; removing entries or clearing the list SHALL pass without it. Every entry SHALL be an absolute path and SHALL NOT be `/`, the home folder, a folder that contains the home or the worktree root, nor hold `..` or shell syntax; one refused entry SHALL refuse the whole value with 400.

#### Scenario: An agent lists a folder for itself
- **GIVEN** a registered key and an empty list
- **WHEN** a PUT sets `/srv/offload` with no signature
- **THEN** it answers 403 and the list stays empty, while the signed request passes and clearing it needs no signature

#### Scenario: Entries that would swallow too much
- **WHEN** a signed PUT sets `/`, the home folder, the parent of the home, the worktree root, a relative path, or `/srv/a/../..`
- **THEN** it answers 400 and nothing is written
