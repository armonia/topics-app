### Requirement: RELEASE-11 — A release runs the native addon built from its own sources

`bun install` in a release folder SHALL leave there the native addon compiled from the
sources of that release. An addon already built from the same sources SHALL be copied
instead of compiled again. The addon of the checkout SHALL NOT be used. When the build
fails, or the addon does not load, the release SHALL fail and the one in service SHALL stay.

From 15/10 to 29/12/2026 every release copied the same addon from the checkout. It had no
disk scanner, and the server fell back in silence.

#### Scenario: the checkout holds an old addon
- **WHEN** a release is built
- **THEN** it SHALL carry the addon built from its own sources

#### Scenario: the native sources did not change
- **WHEN** the next release is built
- **THEN** nothing SHALL be compiled and the addon SHALL be the same

#### Scenario: the native sources changed
- **WHEN** the next release is built
- **THEN** the addon SHALL be compiled again

#### Scenario: the build fails or the addon does not load
- **WHEN** a release is built
- **THEN** the release SHALL fail, and `current` SHALL NOT move

#### Scenario: an install outside the releases folder
- **WHEN** `bun install` runs in a checkout or a worktree
- **THEN** nothing SHALL be compiled
